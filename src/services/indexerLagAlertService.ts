import env from '../config/env';
import logger from '../config/logger';
import prometheusMetricsService from './prometheusMetricsService';

export type LagAlertLevel = 'normal' | 'warning' | 'critical' | 'pager';

export function classifyIndexerLag(lagMs: number): LagAlertLevel {
  if (lagMs >= env.INDEXER_LAG_PAGER_MS) return 'pager';
  if (lagMs >= env.INDEXER_LAG_CRITICAL_MS) return 'critical';
  if (lagMs >= env.INDEXER_LAG_WARN_MS) return 'warning';
  return 'normal';
}

export class IndexerLagAlertService {
  private currentLevel: LagAlertLevel = 'normal';
  private lastTransitionAt = Date.now();

  evaluate(lagMs: number): LagAlertLevel {
    const level = classifyIndexerLag(lagMs);
    if (level !== this.currentLevel) {
      logger[level === 'normal' ? 'info' : 'warn']('[IndexerLagAlert] Level transition', {
        previousLevel: this.currentLevel,
        level,
        lagMs,
        durationMs: Date.now() - this.lastTransitionAt,
      });
      this.currentLevel = level;
      this.lastTransitionAt = Date.now();
    }
    prometheusMetricsService.recordIndexerLagAlertLevel(level);
    return level;
  }
}

export const indexerLagAlertService = new IndexerLagAlertService();
