/**
 * Integration tests for verified-handoff contract event -> local delivery
 * proof-verified state transition (#392).
 *
 * Uses a real in-memory MongoDB (`Delivery`, `EventLog`) and a fake Soroban
 * RPC client injected through `setDeliveryRpcClient`.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { nativeToScVal, rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import Delivery, { DeliveryStatus, IDelivery } from '../../src/models/Delivery';
import EventLog from '../../src/models/EventLog';
import {
  HANDOFF_VERIFIED_EVENT_TOPIC,
  handleHandoffVerifiedEvent,
  parseHandoffVerifiedEvent,
  setDeliveryRpcClient,
  syncHandoffVerifiedEvents,
} from '../../src/indexer/deliveryHandlers';
import { deliveryService } from '../../src/services/delivery.service';
import type { ISorobanRpcClient } from '../../src/services/providers/sorobanRpcClient';

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const CONTRACT_ID = 'CHANDOFFTESTCONTRACT1234567890';

const buildHandoffEvent = (
  deliveryId: string,
  overrides: Partial<{
    id: string;
    ledger: number;
    txHash: string;
    verifiedAt: bigint | number | string;
    proofHash: string;
    recipient: string;
  }> = {},
): StellarRpc.Api.EventResponse => {
  const ledger = overrides.ledger ?? 500;
  const txHash = overrides.txHash ?? `tx-handoff-${ledger}-${crypto.randomBytes(4).toString('hex')}`;
  const valueMap: Record<string, unknown> = {
    verified_at: overrides.verifiedAt ?? BigInt(Math.floor(Date.now() / 1000)),
    proof_hash: overrides.proofHash ?? crypto.createHash('sha256').update('handoff-proof').digest('hex'),
    recipient: overrides.recipient ?? 'GRECIPIENTWALLETADDRESS',
  };

  return {
    id: overrides.id ?? `evt-${ledger}`,
    type: 'contract',
    ledger,
    ledgerClosedAt: new Date().toISOString(),
    contractId: CONTRACT_ID,
    txHash,
    topic: [
      xdr.ScVal.scvSymbol(HANDOFF_VERIFIED_EVENT_TOPIC),
      nativeToScVal(deliveryId, { type: 'string' }),
    ],
    value: nativeToScVal(valueMap),
    inSuccessfulContractCall: true,
    pagingToken: `evt-${ledger}`,
  } as unknown as StellarRpc.Api.EventResponse;
};

describe('handoff_verified contract event -> delivery transition integration (#392)', () => {
  let mongod: MongoMemoryServer;

  const createDelivery = async (
    status: DeliveryStatus = DeliveryStatus.IN_PROGRESS,
  ): Promise<IDelivery> =>
    Delivery.create({
      trackingNumber: `HO-${new Types.ObjectId().toHexString().slice(-10)}`,
      status,
      driverId: 'driver-1',
      contractId: CONTRACT_ID,
    });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Promise.all([Delivery.init(), EventLog.init()]);
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  afterEach(async () => {
    await Promise.all([Delivery.deleteMany({}), EventLog.deleteMany({})]);
  });

  it('syncs a verified-handoff contract event via fake RPC and unlocks delivery completion', async () => {
    const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
    const deliveryId = String(delivery._id);
    const proofHash = crypto.createHash('sha256').update('verified-handoff').digest('hex');
    const event = buildHandoffEvent(deliveryId, {
      txHash: 'tx-handoff-001',
      ledger: 1200,
      proofHash,
      recipient: 'GRECIPIENT123',
    });

    const fakeRpc = {
      getEvents: jest.fn().mockResolvedValue({
        latestLedger: 1205,
        cursor: '1200-1',
        events: [event],
      }),
    } as unknown as ISorobanRpcClient;
    setDeliveryRpcClient(fakeRpc);

    const summary = await syncHandoffVerifiedEvents(1199, CONTRACT_ID);

    expect(summary.processed).toBe(1);
    expect(summary.duplicates).toBe(0);
    expect(summary.ignored).toBe(0);

    const persisted = await Delivery.findById(deliveryId).select('+handoffTokenUsedAt').lean();
    expect(persisted?.handoffTokenUsedAt).toBeInstanceOf(Date);
    expect(persisted?.handoffVerifiedAt).toBeInstanceOf(Date);
    expect(persisted?.handoffVerifiedTxHash).toBe('tx-handoff-001');
    expect(persisted?.handoffProofHash).toBe(proofHash);
    expect(persisted?.handoffVerifiedBy).toBe('GRECIPIENT123');

    const logCount = await EventLog.countDocuments({
      transactionHash: 'tx-handoff-001',
      eventType: 'delivery',
    });
    expect(logCount).toBe(1);

    // Proof gate now permits completion!
    const completed = await deliveryService.updateStatus(deliveryId, DeliveryStatus.COMPLETED);
    expect(completed.status).toBe(DeliveryStatus.COMPLETED);
  });

  it('deduplicates repeated handoff_verified events without double-transitioning', async () => {
    const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
    const deliveryId = String(delivery._id);
    const event = buildHandoffEvent(deliveryId, {
      txHash: 'tx-handoff-dup',
      ledger: 1300,
    });

    const fakeRpc = {
      getEvents: jest.fn().mockResolvedValue({
        latestLedger: 1305,
        cursor: '1300-1',
        events: [event, event],
      }),
    } as unknown as ISorobanRpcClient;
    setDeliveryRpcClient(fakeRpc);

    const firstPass = await syncHandoffVerifiedEvents(1299, CONTRACT_ID);
    const secondPass = await syncHandoffVerifiedEvents(1299, CONTRACT_ID);

    expect(firstPass.processed).toBe(1);
    expect(firstPass.duplicates).toBe(1);
    expect(secondPass.processed).toBe(0);
    expect(secondPass.duplicates).toBe(2);

    expect(
      await EventLog.countDocuments({
        transactionHash: 'tx-handoff-dup',
        eventType: 'delivery',
      }),
    ).toBe(1);
  });

  it('rejects malformed handoff events without corrupting local delivery state', async () => {
    const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
    const deliveryId = String(delivery._id);

    const missingTopicEvent = {
      id: 'bad-1',
      ledger: 1400,
      txHash: 'tx-bad-1',
      topic: [xdr.ScVal.scvSymbol(HANDOFF_VERIFIED_EVENT_TOPIC)],
      value: nativeToScVal({}),
    } as unknown as StellarRpc.Api.EventResponse;

    const wrongTopicEvent = {
      id: 'bad-2',
      ledger: 1401,
      txHash: 'tx-bad-2',
      topic: [
        xdr.ScVal.scvSymbol('other_event'),
        nativeToScVal(deliveryId, { type: 'string' }),
      ],
      value: nativeToScVal({}),
    } as unknown as StellarRpc.Api.EventResponse;

    const badTimestampEvent = buildHandoffEvent(deliveryId, {
      id: 'bad-3',
      ledger: 1402,
      txHash: 'tx-bad-3',
      verifiedAt: 'not-a-date',
    });

    const nonMapValueEvent = {
      id: 'bad-4',
      ledger: 1403,
      txHash: 'tx-bad-4',
      topic: [
        xdr.ScVal.scvSymbol(HANDOFF_VERIFIED_EVENT_TOPIC),
        nativeToScVal(deliveryId, { type: 'string' }),
      ],
      value: nativeToScVal('just-a-string', { type: 'string' }),
    } as unknown as StellarRpc.Api.EventResponse;

    for (const malformed of [
      missingTopicEvent,
      wrongTopicEvent,
      badTimestampEvent,
      nonMapValueEvent,
    ]) {
      expect(parseHandoffVerifiedEvent(malformed)).toBeNull();
      const result = await handleHandoffVerifiedEvent(malformed, CONTRACT_ID);
      expect(result.status).toBe('ignored');
    }

    const persisted = await Delivery.findById(deliveryId).select('+handoffTokenUsedAt').lean();
    expect(persisted?.status).toBe(DeliveryStatus.IN_PROGRESS);
    expect(persisted?.handoffTokenUsedAt).toBeUndefined();
    expect(persisted?.handoffVerifiedTxHash).toBeUndefined();
    expect(await EventLog.countDocuments({})).toBe(0);
  });

  it('ignores events for unknown deliveries or deliveries not in IN_PROGRESS status', async () => {
    const pendingDelivery = await createDelivery(DeliveryStatus.PENDING);
    const unknownEvent = buildHandoffEvent(new Types.ObjectId().toHexString(), {
      txHash: 'tx-unknown',
      ledger: 1500,
    });
    const pendingEvent = buildHandoffEvent(String(pendingDelivery._id), {
      txHash: 'tx-pending',
      ledger: 1501,
    });

    const unknownResult = await handleHandoffVerifiedEvent(unknownEvent, CONTRACT_ID);
    const pendingResult = await handleHandoffVerifiedEvent(pendingEvent, CONTRACT_ID);

    expect(unknownResult.status).toBe('ignored');
    expect(pendingResult.status).toBe('ignored');

    const persistedPending = await Delivery.findById(pendingDelivery._id)
      .select('+handoffTokenUsedAt')
      .lean();
    expect(persistedPending?.status).toBe(DeliveryStatus.PENDING);
    expect(persistedPending?.handoffTokenUsedAt).toBeUndefined();
    expect(await EventLog.countDocuments({})).toBe(0);
  });
});
