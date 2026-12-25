import cron, { ScheduledTask } from 'node-cron';
import env from '../config/env';
import logger from '../config/logger';
import {
  ReconcileBatchOptions,
  ReconciliationBatchResult,
  reconciliationService,
} from '../services/reconciliationService';

const RECONCILIATION_CRON = env.RECONCILIATION_CRON;

let scheduledTask: ScheduledTask | null = null;
let isRunning = false;

/**
 * Runs a single reconciliation sweep across contract-backed escrows, detecting
 * and repairing any optimistic local drift against on-chain Soroban reality.
 *
 * Guarded against overlapping invocations; safe to call directly from tests
 * or on-demand admin triggers.
 */
export const runReconciliationSweep = async (
  options: ReconcileBatchOptions = {},
): Promise<ReconciliationBatchResult | null> => {
  if (isRunning) {
    logger.warn('[ReconciliationJob] Previous sweep still in progress — skipping this tick.');
    return null;
  }

  isRunning = true;
  try {
    const result = await reconciliationService.reconcileAll(options);
    if (result.repairedCount > 0 || result.flaggedCount > 0 || result.errorCount > 0) {
      logger.warn(
        `[ReconciliationJob] Sweep complete — checked=${result.totalChecked} ` +
          `repaired=${result.repairedCount} flagged=${result.flaggedCount} errors=${result.errorCount}`,
      );
    } else {
      logger.debug(
        `[ReconciliationJob] Sweep complete — checked=${result.totalChecked}, all consistent.`,
      );
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    logger.error(`[ReconciliationJob] Sweep failed: ${message}`);
    return null;
  } finally {
    isRunning = false;
  }
};

/**
 * Starts the recurring contract-state reconciliation job. Safe to call once at startup.
 */
export const startReconciliationJob = (): ScheduledTask => {
  if (scheduledTask) {
    return scheduledTask;
  }

  if (!cron.validate(RECONCILIATION_CRON)) {
    throw new Error(`Invalid RECONCILIATION_CRON expression: "${RECONCILIATION_CRON}"`);
  }

  scheduledTask = cron.schedule(RECONCILIATION_CRON, () => {
    void runReconciliationSweep();
  });

  logger.info(`[ReconciliationJob] Job scheduled with cron expression "${RECONCILIATION_CRON}"`);
  return scheduledTask;
};

/** Stops the recurring reconciliation job, if running. */
export const stopReconciliationJob = (): void => {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }
};
