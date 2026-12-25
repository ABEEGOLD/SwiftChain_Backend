import { parseArgs } from 'node:util';
import { connectDatabase, disconnectDatabase } from '../config/database';
import env from '../config/env';
import { escrowIndexerConfig } from '../config/escrow';
import { createDefaultPoller } from '../services/eventPoller';
import { backfill } from '../services/indexerBackfill';

export async function main(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      topics: { type: 'string' },
      batch: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });
  const positive = (value: string | undefined): number => {
    if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
      throw new Error(
        'Usage: pnpm indexer:backfill --from <ledger> --to <ledger> [--topics a,b,c] [--dry-run] [--batch <n>]',
      );
    return Number(value);
  };
  const from = positive(values.from);
  const to = positive(values.to);
  const batch = values.batch === undefined ? env.INDEXER_BATCH_LEDGERS : positive(values.batch);
  if (to < from) throw new Error('--to must be at least --from');
  if (!escrowIndexerConfig.contractId) throw new Error('ESCROW_CONTRACT_ID is required');
  const topics = values.topics?.split(',').map((topic) => topic.trim());
  const poller = createDefaultPoller(topics);
  const dryRun = values['dry-run'] ?? false;
  if (!dryRun) await connectDatabase();
  try {
    const result = await backfill(poller, { from, to, batch, dryRun }, (message) =>
      process.stdout.write(message + '\n'),
    );
    if (result.failed) process.exitCode = 1;
  } finally {
    if (!dryRun) await disconnectDatabase();
  }
}

if (require.main === module)
  void main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
