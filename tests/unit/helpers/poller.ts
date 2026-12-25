import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import EventLog from '../../../src/models/EventLog';
import { IndexerStatus } from '../../../src/models/IndexerStatus';
import { BackfillCheckpoint } from '../../../src/models/BackfillCheckpoint';
import { EventPoller, EventPollerOptions } from '../../../src/services/eventPoller';

export function usePollerDatabase(): void {
  let mongo: MongoMemoryServer;
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Promise.all([EventLog.init(), IndexerStatus.init(), BackfillCheckpoint.init()]);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      EventLog.deleteMany({}),
      IndexerStatus.deleteMany({}),
      BackfillCheckpoint.deleteMany({}),
    ]);
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });
}

export function event(ledger: number, value = 'ok'): rpc.Api.EventResponse {
  return {
    id: 'id-' + ledger,
    ledger,
    txHash: 'tx-' + ledger,
    ledgerClosedAt: '2026-01-01T00:00:00Z',
    topic: [xdr.ScVal.scvSymbol('escrow_funded'), nativeToScVal('delivery-' + ledger)],
    value: nativeToScVal(value),
  } as rpc.Api.EventResponse;
}

export function fixture(options: Partial<EventPollerOptions> = {}): {
  poller: EventPoller;
  getEvents: jest.Mock;
  handle: jest.Mock;
} {
  const getEvents = jest.fn().mockResolvedValue({ events: [] });
  const handle = jest.fn().mockResolvedValue(undefined);
  const poller = new EventPoller({
    rpc: { getEvents, getLatestLedger: async () => ({ sequence: 5000 }) },
    network: 'testnet',
    contractId: 'CESCROW',
    subscriptions: [{ eventType: 'escrow', topic: 'escrow_funded', handle }],
    pageSize: 10,
    intervalMs: 1000,
    validatePayloads: false,
    ...options,
  });
  return { poller, getEvents, handle };
}
