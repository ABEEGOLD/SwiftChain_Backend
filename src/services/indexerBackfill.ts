import { BackfillCheckpoint } from '../models/BackfillCheckpoint';
import { EventPoller } from './eventPoller';

export interface BackfillOptions {
  from: number;
  to: number;
  batch: number;
  dryRun: boolean;
}

interface Counts {
  fetched: number;
  persisted: number;
  skippedDuplicate: number;
  failed: number;
}

export async function backfill(
  poller: EventPoller,
  options: BackfillOptions,
  report: (message: string) => void,
): Promise<Counts> {
  const { from, to, batch, dryRun } = options;
  if (![from, to, batch].every((n) => Number.isSafeInteger(n) && n > 0) || to < from)
    throw new Error('Expected positive ledger numbers, from <= to, and a positive batch size');
  const { key, head } = await poller.backfillContext(from, to);
  const checkpoint = dryRun ? null : await BackfillCheckpoint.findById(key).lean();
  let next = checkpoint ? checkpoint.lastLedger + 1 : from;
  const totals = { fetched: 0, persisted: 0, skippedDuplicate: 0, failed: 0 };
  const format = (counts: Counts): string =>
    `fetched=${counts.fetched} persisted=${counts.persisted} skipped-duplicate=${counts.skippedDuplicate} failed=${counts.failed}`;
  try {
    while (next <= Math.min(to, head)) {
      const result = await poller.ingestRange(next, Math.min(to, next + batch - 1), head, dryRun);
      if (result.toLedger < next) throw new Error('Backfill made no progress');
      const counts = {
        fetched: result.fetched,
        persisted: result.processed,
        skippedDuplicate: result.duplicates,
        failed: result.failed,
      };
      totals.fetched += counts.fetched;
      totals.persisted += counts.persisted;
      totals.skippedDuplicate += counts.skippedDuplicate;
      totals.failed += counts.failed;
      if (!dryRun)
        await BackfillCheckpoint.updateOne(
          { _id: key },
          { $max: { lastLedger: result.toLedger } },
          { upsert: true },
        );
      report(`${next}-${result.toLedger} ${format(counts)}`);
      next = result.toLedger + 1;
    }
    if (next <= to)
      throw new Error(`Network head is ${head}. Resume from ledger ${next} when available.`);
    if (!dryRun) await BackfillCheckpoint.deleteOne({ _id: key });
    return totals;
  } finally {
    report(`${dryRun ? 'Dry run' : 'Backfill'} summary ${format(totals)}`);
  }
}
