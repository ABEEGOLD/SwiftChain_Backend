import cron, { ScheduledTask } from 'node-cron';
import env from '../config/env';
import logger from '../config/logger';
import {
  escrowReconciliationService,
  ReconcileBatchOptions,
  ReconciliationBatchResult,
} from '../services/escrowReconciliationService';

/**
 * Cron expression driving the escrow reconciliation sweep. Defaults to every
 * 5 minutes. Override with the `ESCROW_RECONCILIATION_CRON` environment variable.
 */
const RECONCILIATION_CRON = env.ESCROW_RECONCILIATION_CRON;

let scheduledTask: ScheduledTask | null = null;
let isRunning = false;

/**
 * Run one reconciliation sweep. Exported separately from the scheduler so it
 * can be invoked from tests or admin tooling without waiting for the next tick.
 *
 * Re-entrancy is guarded: overlapping ticks are skipped with a warning, and
 * failures are logged rather than thrown so a bad tick cannot crash the
 * scheduler. Returns `null` when skipped or failed.
 */
export const runEscrowReconciliationSweep = async (
  options: ReconcileBatchOptions = {},
): Promise<ReconciliationBatchResult | null> => {
  if (isRunning) {
    logger.warn(
      '[EscrowReconciliation] Previous reconciliation sweep still in progress — skipping this tick.',
    );
    return null;
  }

  isRunning = true;
  try {
    const result = await escrowReconciliationService.reconcileAll(options);
    logger.info(
      `[EscrowReconciliation] Sweep complete — checked=${result.totalChecked} ` +
        `consistent=${result.consistentCount} repaired=${result.repairedCount} ` +
        `mismatch=${result.mismatchCount} error=${result.errorCount} ` +
        `skipped=${result.skippedCount}`,
    );
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error(`[EscrowReconciliation] Sweep failed: ${message}`);
    return null;
  } finally {
    isRunning = false;
  }
};

/**
 * Start the recurring background reconciliation job. Safe to call once at
 * process startup; repeated calls return the existing task.
 */
export const startEscrowReconciliationJob = (): ScheduledTask => {
  if (scheduledTask) {
    return scheduledTask;
  }

  if (!cron.validate(RECONCILIATION_CRON)) {
    throw new Error(`Invalid ESCROW_RECONCILIATION_CRON expression: "${RECONCILIATION_CRON}"`);
  }

  scheduledTask = cron.schedule(RECONCILIATION_CRON, () => {
    void runEscrowReconciliationSweep();
  });

  logger.info(`[EscrowReconciliation] Job scheduled with cron expression "${RECONCILIATION_CRON}"`);

  return scheduledTask;
};

/** Stop the recurring reconciliation job, if running. */
export const stopEscrowReconciliationJob = (): void => {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }
};
