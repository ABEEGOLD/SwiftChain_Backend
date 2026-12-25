import { fixture, event, usePollerDatabase } from '../helpers/poller';
import EventLog from '../../../src/models/EventLog';
import logger from '../../../src/config/logger';
import { computeEventHashFromRpcEvent } from '../../../src/utils/eventHash';
import { computeEventPayloadHash } from '../../../src/services/eventPoller';

usePollerDatabase();
it('bounds oversized XDR after hashing, logs the topic and tx, continues and deduplicates', async () => {
  const warn = jest.spyOn(logger, 'warn');
  const oversized = event(1, 'x'.repeat(4096));
  const { poller, getEvents, handle } = fixture({ maxPayloadBytes: 128 });
  getEvents.mockResolvedValueOnce({ events: [oversized, event(2)] });
  await expect(poller.ingestRange(1, 2, 2)).resolves.toMatchObject({ processed: 2 });
  expect(handle).toHaveBeenCalledTimes(2);
  const record = await EventLog.findOne({ transactionHash: 'tx-1' });
  expect(record?.eventHash).toBe(computeEventHashFromRpcEvent(oversized, 'CESCROW'));
  expect(record?.eventData).toMatchObject({
    truncated: true,
    payloadHash: computeEventPayloadHash(oversized),
  });
  const { truncated, preview } = record!.eventData!;
  expect(Buffer.byteLength(JSON.stringify({ truncated, preview }))).toBe(128);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('truncated'),
    expect.objectContaining({ transactionHash: 'tx-1', topic: 'escrow_funded' }),
  );
  expect((await EventLog.findOne({ transactionHash: 'tx-2' }))?.eventData).not.toHaveProperty(
    'truncated',
  );
  const replay = fixture({ maxPayloadBytes: 10000 });
  replay.getEvents.mockResolvedValueOnce({ events: [oversized] });
  await expect(replay.poller.ingestRange(1, 1, 2)).resolves.toMatchObject({ duplicates: 1 });
  expect(replay.handle).not.toHaveBeenCalled();
  expect(await EventLog.countDocuments()).toBe(2);
});
