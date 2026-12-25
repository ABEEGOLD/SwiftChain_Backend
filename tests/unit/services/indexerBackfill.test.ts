import { fixture, event, usePollerDatabase } from '../helpers/poller';
import { backfill } from '../../../src/services/indexerBackfill';
import { BackfillCheckpoint } from '../../../src/models/BackfillCheckpoint';
import { IndexerStatus } from '../../../src/models/IndexerStatus';
import EventLog from '../../../src/models/EventLog';
import { createDefaultPoller } from '../../../src/services/eventPoller';

usePollerDatabase();
const options = { from: 1, to: 4, batch: 2, dryRun: false };
it('resumes at the unfinished batch and deduplicates subsequent replays without moving live state', async () => {
  await IndexerStatus.create({ network: 'testnet', lastProcessedLedger: 42 });
  const { poller, getEvents, handle } = fixture();
  const report = jest.fn();
  getEvents
    .mockResolvedValueOnce({ events: [event(1)] })
    .mockRejectedValueOnce(new Error('offline'));
  await expect(backfill(poller, options, report)).rejects.toThrow('offline');
  expect(await BackfillCheckpoint.findOne()).toMatchObject({ lastLedger: 2 });
  getEvents.mockResolvedValueOnce({ events: [event(4)] });
  await expect(backfill(poller, options, report)).resolves.toMatchObject({ persisted: 1 });
  expect(getEvents.mock.calls[2][0]).toMatchObject({ startLedger: 3, endLedger: 5 });
  expect(await BackfillCheckpoint.countDocuments()).toBe(0);
  getEvents
    .mockResolvedValueOnce({ events: [event(1)] })
    .mockResolvedValueOnce({ events: [event(4)] });
  await expect(backfill(poller, options, report)).resolves.toEqual({
    fetched: 2,
    persisted: 0,
    skippedDuplicate: 2,
    failed: 0,
  });
  expect(handle).toHaveBeenCalledTimes(2);
  expect(await EventLog.countDocuments()).toBe(2);
  expect(await IndexerStatus.findOne()).toMatchObject({ lastProcessedLedger: 42 });
  expect(report).toHaveBeenLastCalledWith(expect.stringContaining('skipped-duplicate=2'));
});
it('previews all batches without writes or dispatch', async () => {
  const { poller, getEvents, handle } = fixture();
  getEvents.mockResolvedValueOnce({ events: [event(2)] });
  await expect(backfill(poller, { ...options, dryRun: true }, jest.fn())).resolves.toMatchObject({
    fetched: 1,
    persisted: 0,
  });
  expect(getEvents).toHaveBeenCalledTimes(2);
  expect(handle).not.toHaveBeenCalled();
  expect(await EventLog.countDocuments()).toBe(0);
  expect(await BackfillCheckpoint.countDocuments()).toBe(0);
  expect(await IndexerStatus.countDocuments()).toBe(0);
});
it('accepts schema-known topics and rejects unregistered ones', () => {
  expect(() => createDefaultPoller(['escrow_released', 'escrow_refunded'])).not.toThrow();
  expect(() => createDefaultPoller(['bad_topic'])).toThrow('Unregistered');
});

it('reports failed handlers separately from successfully processed events', async () => {
  const { poller, getEvents, handle } = fixture();
  const report = jest.fn();
  getEvents.mockResolvedValueOnce({ events: [event(1), event(2)] });
  handle.mockRejectedValueOnce(new Error('failed handler'));
  await expect(backfill(poller, options, report)).resolves.toEqual({
    fetched: 2,
    persisted: 1,
    skippedDuplicate: 0,
    failed: 1,
  });
  expect(report).toHaveBeenCalledWith('1-2 fetched=2 persisted=1 skipped-duplicate=0 failed=1');
  expect(await EventLog.findOne({ transactionHash: 'tx-1' })).toMatchObject({ status: 'failed' });
});
