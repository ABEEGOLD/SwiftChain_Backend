import cron, { ScheduledTask } from 'node-cron';
import logger from '../config/logger';
import { escrowProofService } from '../services/escrowProofService';

let task: ScheduledTask | null = null;
let running = false;

export async function runEscrowProofPurge(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await escrowProofService.purgeExpiredProofs();
  } catch (error) {
    logger.error('[EscrowProofPurgeJob] Purge failed', { error });
  } finally {
    running = false;
  }
}

export function startEscrowProofPurgeJob(): ScheduledTask {
  if (!task) task = cron.schedule('17 2 * * *', () => void runEscrowProofPurge());
  return task;
}

export function stopEscrowProofPurgeJob(): void {
  task?.stop();
  task = null;
}
