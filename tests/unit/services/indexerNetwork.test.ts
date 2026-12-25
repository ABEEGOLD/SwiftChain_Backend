import { fixture, usePollerDatabase } from '../helpers/poller';
import { resolveStartLedger } from '../../../src/services/eventPoller';
import { IndexerStatus } from '../../../src/models/IndexerStatus';
import {
  recordProcessedLedger,
  recordBatchWithCheckpoint,
} from '../../../src/services/eventLogService';
import EventLog from '../../../src/models/EventLog';

usePollerDatabase();
it('keeps separate cursors across switches, including both EventLog checkpoint paths', async () => {
  await recordProcessedLedger(41, 'testnet');
  expect(await resolveStartLedger('mainnet')).toBe(1);
  await EventLog.recordEventWithCheckpointFallback(
    { transactionHash: 'main', ledgerSequence: 60, eventType: 'delivery' },
    60,
    'mainnet',
  );
  await recordBatchWithCheckpoint(
    [new EventLog({ transactionHash: 'local', ledgerSequence: 90, eventType: 'delivery' })],
    90,
    'standalone',
  );
  const { poller, getEvents } = fixture({ network: 'testnet', batchLedgers: 2 });
  await poller.pollOnce();
  expect(getEvents).toHaveBeenCalledWith(
    expect.objectContaining({ startLedger: 42, endLedger: 44 }),
  );
  expect(await resolveStartLedger('mainnet')).toBe(61);
  expect(await resolveStartLedger('standalone')).toBe(91);
  expect(await resolveStartLedger('testnet')).toBe(44);
  expect(await IndexerStatus.countDocuments()).toBe(3);
});
it('never supplies the startup address to another network', () => {
  jest.isolateModules(() => {
    jest.doMock('../../../src/config/env', () => ({
      STELLAR_NETWORK: 'testnet',
      ESCROW_CONTRACT_ID: 'CLEGACY',
      ESCROW_CONTRACT_IDS: { testnet: 'CTEST', mainnet: 'CMAIN' },
    }));
    const { resolveEscrowIndexerConfig } = jest.requireActual<
      typeof import('../../../src/config/escrow')
    >('../../../src/config/escrow');
    expect(resolveEscrowIndexerConfig().contractId).toBe('CTEST');
    expect(resolveEscrowIndexerConfig('mainnet').contractId).toBe('CMAIN');
    expect(resolveEscrowIndexerConfig('standalone').contractId).toBe('');
    expect(resolveEscrowIndexerConfig('testnet').contractId).toBe('CTEST');
  });
});
