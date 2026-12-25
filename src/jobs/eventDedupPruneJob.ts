import cron, { ScheduledTask } from 'node-cron';
import EventLog from '../models/EventLog';
import env from '../config/env';
import logger from '../config/logger';
import prometheusMetricsService from '../services/prometheusMetricsService';

let task: ScheduledTask | null = null;

export async function pruneEventDedupIndex(batchSize = 500): Promise<{ deleted: number; durationMs: number }> {
  const started = Date.now();
  const cutoff = new Date(Date.now() - env.EVENT_DEDUP_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const candidates = await EventLog.find({ createdAt: { $lt: cutoff }, status: 'processed' }).select({ _id: 1 }).sort({ createdAt: 1 }).limit(batchSize).lean();
  const result = candidates.length ? await EventLog.deleteMany({ _id: { $in: candidates.map((entry) => entry._id) } }) : { deletedCount: 0 };
  const output = { deleted: result.deletedCount, durationMs: Date.now() - started };
  prometheusMetricsService.recordDedupPruned(output.deleted);
  logger.info('[EventDedupPruneJob] Dedup entries pruned', output);
  return output;
}

export function startEventDedupPruneJob(): ScheduledTask {
  if (!task) task = cron.schedule('23 3 * * *', () => void pruneEventDedupIndex());
  return task;
}

export function stopEventDedupPruneJob(): void {
  task?.stop();
  task = null;
}
