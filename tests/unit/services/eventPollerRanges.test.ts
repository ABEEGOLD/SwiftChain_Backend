import { fixture, event, usePollerDatabase } from '../helpers/poller';
import { IndexerStatus } from '../../../src/models/IndexerStatus';
import EventLog from '../../../src/models/EventLog';
import env from '../../../src/config/env';

usePollerDatabase();
const network = 'testnet';
it('bounds a large gap and checkpoints only the persisted window', async () => {
  await IndexerStatus.create({ network, lastProcessedLedger: 10 });
  const { poller, getEvents } = fixture();
  const last = 10 + env.INDEXER_BATCH_LEDGERS;
  getEvents.mockResolvedValueOnce({ events: [event(last), event(last + 1)] });
  await expect(poller.pollOnce()).resolves.toMatchObject({ processed: 1, toLedger: last });
  expect(getEvents).toHaveBeenCalledWith(
    expect.objectContaining({ startLedger: 11, endLedger: last + 1 }),
  );
  expect(await IndexerStatus.findOne({ network })).toMatchObject({ lastProcessedLedger: last });
  expect(await EventLog.distinct('ledgerSequence')).toEqual([last]);
});
it.each([
  [8, 7, 10],
  [11, 12, 10],
  [0, 0, 10],
  [1, 1, 0],
])('skips empty range %i..%i head %i', async (from, to, head) => {
  const { poller, getEvents } = fixture();
  await expect(poller.ingestRange(from, to, head)).resolves.toMatchObject({ fetched: 0 });
  expect(getEvents).not.toHaveBeenCalled();
  expect(await IndexerStatus.countDocuments()).toBe(0);
});
it.each([
  [7, 7, 10, 7],
  [7, 14, 10, 10],
  [3, 8, 10, 8],
])('requests %i..%i within head %i', async (from, to, head, end) => {
  const { poller, getEvents } = fixture();
  await expect(poller.ingestRange(from, to, head)).resolves.toMatchObject({ toLedger: end });
  expect(getEvents).toHaveBeenCalledWith(
    expect.objectContaining({ startLedger: from, endLedger: end + 1 }),
  );
});
it('does not advance on a failed persistence operation', async () => {
  await IndexerStatus.create({ network, lastProcessedLedger: 9 });
  const { poller, getEvents } = fixture();
  getEvents.mockResolvedValueOnce({ events: [event(10)] });
  jest.spyOn(EventLog, 'bulkWrite').mockRejectedValueOnce(new Error('write failed'));
  await expect(poller.pollOnce()).rejects.toThrow('write failed');
  expect(await IndexerStatus.findOne({ network })).toMatchObject({ lastProcessedLedger: 9 });
});

it('never checkpoints an incomplete page when a cursor stalls', async () => {
  await IndexerStatus.create({ network, lastProcessedLedger: 9 });
  const { poller, getEvents } = fixture();
  getEvents.mockResolvedValue({ events: [event(10)], cursor: 'stuck' });
  await expect(poller.pollOnce()).rejects.toThrow('Stalled');
  expect(getEvents).toHaveBeenCalledTimes(2);
  expect(getEvents.mock.calls[1][0]).not.toHaveProperty('endLedger');
  expect(await IndexerStatus.findOne({ network })).toMatchObject({ lastProcessedLedger: 9 });
});
