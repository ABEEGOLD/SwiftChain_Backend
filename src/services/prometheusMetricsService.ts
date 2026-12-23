import mongoose from 'mongoose';
import { redisClient } from '../config/redis';
import { getAllCircuitBreakerStatuses } from '../utils/circuitBreaker';
import socketMetricsService from './socketMetricsService';
import { getIndexerLagSnapshot } from './monitorService';
import AuditLog from '../models/AuditLog';

const LATENCY_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const TOKEN_LIFETIME_BUCKETS_SECONDS = [1, 5, 15, 30, 60, 120, 300, 600, 1800, 3600, 86400];

export const PROOF_VERIFICATION_OUTCOMES = [
  'success',
  'forged',
  'expired',
  'reused',
  'malformed',
  'network-failure',
] as const;

export type ProofVerificationOutcome = (typeof PROOF_VERIFICATION_OUTCOMES)[number];

export interface ProofVerificationSummary {
  interval: string;
  windowStart: string;
  windowEnd: string;
  total: number;
  outcomes: Record<ProofVerificationOutcome, number>;
  successRate: number;
  failureRate: number;
  topFailureReasons: Array<{ reason: ProofVerificationOutcome; count: number; percentage: number }>;
  expiryPatterns: Array<{ hour: string; total: number; expired: number }>;
}

const INTERVAL_MS_MAP: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

const normalizeAuditOutcome = (rawOutcome: unknown): ProofVerificationOutcome => {
  switch (rawOutcome) {
    case 'verified':
    case 'success':
      return 'success';
    case 'expired':
      return 'expired';
    case 'reused':
      return 'reused';
    case 'malformed':
      return 'malformed';
    case 'network-failure':
      return 'network-failure';
    case 'forged':
    case 'invalid':
    default:
      return 'forged';
  }
};

interface HistogramSnapshot {
  count: number;
  sumSeconds: number;
  bucketCounts: number[];
}

interface MongoPoolSnapshot {
  total: number;
  available: number;
  introspectionAvailable: boolean;
}

const escapeLabel = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

const labelsToString = (labels: Record<string, string | number>): string =>
  '{' +
  Object.entries(labels)
    .map(([key, value]) => key + '="' + escapeLabel(String(value)) + '"')
    .join(',') +
  '}';

const safeMetricLabel = (value: string): string =>
  value.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 100) || 'unknown';

const readMongoPoolSnapshot = (): MongoPoolSnapshot => {
  try {
    const connection = mongoose.connection;
    const topology = (
      connection.getClient() as unknown as {
        topology?: {
          s?: {
            servers?: Map<
              string,
              {
                s?: {
                  pool?: {
                    totalConnectionCount?: number;
                    availableConnectionCount?: number;
                  };
                };
              }
            >;
          };
        };
      }
    ).topology;

    const servers = topology?.s?.servers;
    if (!servers || typeof servers.values !== 'function') {
      return { total: 0, available: 0, introspectionAvailable: false };
    }

    let total = 0;
    let available = 0;
    let poolsFound = 0;
    for (const server of servers.values()) {
      const pool = server.s?.pool;
      if (!pool) continue;
      poolsFound += 1;
      total += pool.totalConnectionCount ?? 0;
      available += pool.availableConnectionCount ?? 0;
    }

    return { total, available, introspectionAvailable: poolsFound > 0 };
  } catch {
    return { total: 0, available: 0, introspectionAvailable: false };
  }
};

/**
 * Collects process-local HTTP metrics and snapshots of existing operational
 * dependencies. Request labels use Express route templates rather than raw
 * URLs so identifiers and arbitrary query strings never become metric labels.
 */
class PrometheusMetricsService {
  private readonly requestCounters = new Map<string, number>();
  private readonly requestHistograms = new Map<string, HistogramSnapshot>();
  private readonly indexerEventsProcessed = new Map<string, number>();
  private readonly indexerEventsFailed = new Map<string, number>();
  private indexerIngestionErrorsTotal = 0;
  private indexerLastProcessedLedger = 0;
  private indexerCurrentLagLedgers = 0;
  private indexerLagHighWaterMark = 0;
  private hasObservedIndexerLag = false;
  private readonly handoffVerificationsTotal = new Map<ProofVerificationOutcome, number>();
  private handoffTokenLifetimeHistogram: HistogramSnapshot = {
    count: 0,
    sumSeconds: 0,
    bucketCounts: TOKEN_LIFETIME_BUCKETS_SECONDS.map(() => 0),
  };
  private qrV1LegacyUsedTotal = 0;
  private readonly escrowVerifyDuration = new Map<string, HistogramSnapshot>();
  private readonly escrowVerifyResults = new Map<string, number>();
  private readonly escrowVerifyFailures = new Map<string, number>();
  private readonly escrowVerificationEvents = new Map<string, number>();
  private reconciliationRunsTotal = 0;
  private reconciliationSkippedTotal = 0;
  private reconciliationDurationSeconds = 0;
  private reconciliationLagSeconds = 0;

  public recordReconciliationRun(durationMs: number, lagMs = 0): void {
    this.reconciliationRunsTotal += 1;
    this.reconciliationDurationSeconds += Math.max(0, durationMs) / 1000;
    this.reconciliationLagSeconds = Math.max(this.reconciliationLagSeconds, Math.max(0, lagMs) / 1000);
  }

  public recordReconciliationSkipped(): void {
    this.reconciliationSkippedTotal += 1;
  }

  public recordEscrowVerification(
    network: string,
    result: 'verified' | 'drift' | 'failed',
    durationMs: number,
  ): void {
    const safeNetwork = safeMetricLabel(network);
    const resultKey = `${safeNetwork}:${result}`;
    this.escrowVerifyResults.set(resultKey, (this.escrowVerifyResults.get(resultKey) ?? 0) + 1);
    if (result === 'failed') {
      this.escrowVerifyFailures.set(safeNetwork, (this.escrowVerifyFailures.get(safeNetwork) ?? 0) + 1);
    }
    const histogram = this.escrowVerifyDuration.get(safeNetwork) ?? { count: 0, sumSeconds: 0, bucketCounts: LATENCY_BUCKETS_SECONDS.map(() => 0) };
    const seconds = Math.max(0, durationMs) / 1000;
    histogram.count += 1;
    histogram.sumSeconds += seconds;
    LATENCY_BUCKETS_SECONDS.forEach((boundary, index) => { if (seconds <= boundary) histogram.bucketCounts[index] += 1; });
    this.escrowVerifyDuration.set(safeNetwork, histogram);
  }

  public recordEscrowVerificationEvent(event: string): void {
    this.escrowVerificationEvents.set(event, (this.escrowVerificationEvents.get(event) ?? 0) + 1);
  }

  public recordHandoffVerification(
    outcome: ProofVerificationOutcome,
    tokenLifetimeSeconds?: number,
  ): void {
    this.handoffVerificationsTotal.set(
      outcome,
      (this.handoffVerificationsTotal.get(outcome) ?? 0) + 1,
    );

    if (
      typeof tokenLifetimeSeconds === 'number' &&
      Number.isFinite(tokenLifetimeSeconds) &&
      tokenLifetimeSeconds >= 0
    ) {
      this.handoffTokenLifetimeHistogram.count += 1;
      this.handoffTokenLifetimeHistogram.sumSeconds += tokenLifetimeSeconds;
      TOKEN_LIFETIME_BUCKETS_SECONDS.forEach((boundary, index) => {
        if (tokenLifetimeSeconds <= boundary) {
          this.handoffTokenLifetimeHistogram.bucketCounts[index] += 1;
        }
      });
    }
  }

  public recordQrV1LegacyUsed(): void {
    this.qrV1LegacyUsedTotal += 1;
  }

  public getHandoffMetricsSnapshot(): {
    verificationsTotal: Record<ProofVerificationOutcome, number>;
    tokenLifetimeCount: number;
    tokenLifetimeSumSeconds: number;
    qrV1LegacyUsedTotal: number;
  } {
    const verificationsTotal = {} as Record<ProofVerificationOutcome, number>;
    for (const outcome of PROOF_VERIFICATION_OUTCOMES) {
      verificationsTotal[outcome] = this.handoffVerificationsTotal.get(outcome) ?? 0;
    }
    return {
      verificationsTotal,
      tokenLifetimeCount: this.handoffTokenLifetimeHistogram.count,
      tokenLifetimeSumSeconds: this.handoffTokenLifetimeHistogram.sumSeconds,
      qrV1LegacyUsedTotal: this.qrV1LegacyUsedTotal,
    };
  }

  public resetHandoffMetrics(): void {
    this.handoffVerificationsTotal.clear();
    this.handoffTokenLifetimeHistogram = {
      count: 0,
      sumSeconds: 0,
      bucketCounts: TOKEN_LIFETIME_BUCKETS_SECONDS.map(() => 0),
    };
    this.qrV1LegacyUsedTotal = 0;
  }

  public async getProofVerificationSummary(interval = '24h'): Promise<ProofVerificationSummary> {
    const normalizedInterval = Object.prototype.hasOwnProperty.call(INTERVAL_MS_MAP, interval)
      ? interval
      : '24h';
    const windowMs = INTERVAL_MS_MAP[normalizedInterval];
    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - windowMs);

    const records = await AuditLog.find({
      action: 'handoff.scan',
      createdAt: { $gte: windowStart, $lte: windowEnd },
    })
      .select('meta.tokenOutcome meta.failureReason createdAt')
      .lean();

    const outcomes: Record<ProofVerificationOutcome, number> = {
      success: 0,
      forged: 0,
      expired: 0,
      reused: 0,
      malformed: 0,
      'network-failure': 0,
    };

    const hourlyMap = new Map<string, { total: number; expired: number }>();

    for (const record of records) {
      const meta = (record as { meta?: { tokenOutcome?: unknown; failureReason?: unknown } }).meta;
      const outcome = normalizeAuditOutcome(meta?.failureReason ?? meta?.tokenOutcome);
      outcomes[outcome] += 1;

      const createdAt = (record as { createdAt?: Date }).createdAt ?? windowEnd;
      const hourKey = new Date(createdAt).toISOString().slice(0, 13) + ':00:00.000Z';
      const bucket = hourlyMap.get(hourKey) ?? { total: 0, expired: 0 };
      bucket.total += 1;
      if (outcome === 'expired') bucket.expired += 1;
      hourlyMap.set(hourKey, bucket);
    }

    const total = records.length;
    const failureTotal = total - outcomes.success;
    const successRate = total > 0 ? Number(((outcomes.success / total) * 100).toFixed(2)) : 0;
    const failureRate = total > 0 ? Number(((failureTotal / total) * 100).toFixed(2)) : 0;

    const topFailureReasons = PROOF_VERIFICATION_OUTCOMES.filter(
      (outcome) => outcome !== 'success' && outcomes[outcome] > 0,
    )
      .map((reason) => ({
        reason,
        count: outcomes[reason],
        percentage:
          failureTotal > 0 ? Number(((outcomes[reason] / failureTotal) * 100).toFixed(2)) : 0,
      }))
      .sort((a, b) => b.count - a.count);

    const expiryPatterns = Array.from(hourlyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hour, counts]) => ({ hour, ...counts }));

    return {
      interval: normalizedInterval,
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      total,
      outcomes,
      successRate,
      failureRate,
      topFailureReasons,
      expiryPatterns,
    };
  }

  public recordIndexerEventProcessed(eventType: string): void {
    const label = safeMetricLabel(eventType);
    this.indexerEventsProcessed.set(label, (this.indexerEventsProcessed.get(label) ?? 0) + 1);
  }

  public recordIndexerEventFailed(eventType: string): void {
    const label = safeMetricLabel(eventType);
    this.indexerEventsFailed.set(label, (this.indexerEventsFailed.get(label) ?? 0) + 1);
  }

  public recordIndexerIngestionError(): void {
    this.indexerIngestionErrorsTotal += 1;
  }

  public recordIndexerLedgerProgress(lastProcessedLedger: number, networkLedger?: number): void {
    if (Number.isFinite(lastProcessedLedger) && lastProcessedLedger >= 0) {
      this.indexerLastProcessedLedger = Math.max(
        this.indexerLastProcessedLedger,
        Math.floor(lastProcessedLedger),
      );
    }

    if (typeof networkLedger === 'number' && Number.isFinite(networkLedger)) {
      const lag = Math.max(0, Math.floor(networkLedger) - Math.floor(lastProcessedLedger));
      this.indexerCurrentLagLedgers = lag;
      this.indexerLagHighWaterMark = Math.max(this.indexerLagHighWaterMark, lag);
      this.hasObservedIndexerLag = true;
    }
  }

  public getIndexerMetricsSnapshot(): {
    eventsProcessed: Record<string, number>;
    eventsFailed: Record<string, number>;
    ingestionErrorsTotal: number;
    lastProcessedLedger: number;
    lagLedgers: number;
    lagHighWaterMark: number;
  } {
    return {
      eventsProcessed: Object.fromEntries(this.indexerEventsProcessed),
      eventsFailed: Object.fromEntries(this.indexerEventsFailed),
      ingestionErrorsTotal: this.indexerIngestionErrorsTotal,
      lastProcessedLedger: this.indexerLastProcessedLedger,
      lagLedgers: this.indexerCurrentLagLedgers,
      lagHighWaterMark: this.indexerLagHighWaterMark,
    };
  }

  public resetIndexerMetrics(): void {
    this.indexerEventsProcessed.clear();
    this.indexerEventsFailed.clear();
    this.indexerIngestionErrorsTotal = 0;
    this.indexerLastProcessedLedger = 0;
    this.indexerCurrentLagLedgers = 0;
    this.indexerLagHighWaterMark = 0;
    this.hasObservedIndexerLag = false;
  }

  public recordRequest(
    method: string,
    route: string,
    statusCode: number,
    durationMs: number,
  ): void {
    const normalizedMethod = method.toUpperCase();
    const normalizedRoute = route || 'unmatched';
    const counterKey = JSON.stringify([normalizedMethod, normalizedRoute, statusCode]);
    this.requestCounters.set(counterKey, (this.requestCounters.get(counterKey) ?? 0) + 1);

    const histogramKey = JSON.stringify([normalizedMethod, normalizedRoute]);
    let histogram = this.requestHistograms.get(histogramKey);
    if (!histogram) {
      histogram = {
        count: 0,
        sumSeconds: 0,
        bucketCounts: LATENCY_BUCKETS_SECONDS.map(() => 0),
      };
      this.requestHistograms.set(histogramKey, histogram);
    }

    const durationSeconds = Math.max(0, durationMs) / 1000;
    histogram.count += 1;
    histogram.sumSeconds += durationSeconds;
    LATENCY_BUCKETS_SECONDS.forEach((boundary, index) => {
      if (durationSeconds <= boundary) histogram!.bucketCounts[index] += 1;
    });
  }

  public async render(): Promise<string> {
    const lines: string[] = [];
    const gauge = (name: string, help: string, value: number): void => {
      lines.push(
        '# HELP ' + name + ' ' + help,
        '# TYPE ' + name + ' gauge',
        name + ' ' + (Number.isFinite(value) ? value : 0),
      );
    };
    const counter = (name: string, help: string, value: number): void => {
      lines.push(
        '# HELP ' + name + ' ' + help,
        '# TYPE ' + name + ' counter',
        name + ' ' + (Number.isFinite(value) ? value : 0),
      );
    };

    lines.push(
      '# HELP swiftchain_http_requests_total Total HTTP requests served by route.',
      '# TYPE swiftchain_http_requests_total counter',
    );
    for (const [key, value] of this.requestCounters) {
      const [method, route, statusCode] = JSON.parse(key) as [string, string, number];
      lines.push(
        'swiftchain_http_requests_total' +
          labelsToString({ method, route, status_code: statusCode }) +
          ' ' +
          value,
      );
    }

    lines.push(
      '# HELP swiftchain_http_request_duration_seconds HTTP request duration in seconds.',
      '# TYPE swiftchain_http_request_duration_seconds histogram',
    );
    for (const [key, histogram] of this.requestHistograms) {
      const [method, route] = JSON.parse(key) as [string, string];
      LATENCY_BUCKETS_SECONDS.forEach((boundary, index) => {
        lines.push(
          'swiftchain_http_request_duration_seconds_bucket' +
            labelsToString({ method, route, le: boundary }) +
            ' ' +
            histogram.bucketCounts[index],
        );
      });
      lines.push(
        'swiftchain_http_request_duration_seconds_bucket' +
          labelsToString({ method, route, le: '+Inf' }) +
          ' ' +
          histogram.count,
        'swiftchain_http_request_duration_seconds_sum' +
          labelsToString({ method, route }) +
          ' ' +
          histogram.sumSeconds,
        'swiftchain_http_request_duration_seconds_count' +
          labelsToString({ method, route }) +
          ' ' +
          histogram.count,
      );
    }

    gauge('swiftchain_process_uptime_seconds', 'Process uptime in seconds.', process.uptime());
    const memory = process.memoryUsage();
    gauge(
      'swiftchain_process_resident_memory_bytes',
      'Resident process memory in bytes.',
      memory.rss,
    );
    gauge(
      'swiftchain_process_heap_used_bytes',
      'Node.js heap memory used in bytes.',
      memory.heapUsed,
    );
    gauge(
      'swiftchain_process_heap_total_bytes',
      'Node.js heap memory allocated in bytes.',
      memory.heapTotal,
    );

    const mongoPool = readMongoPoolSnapshot();
    gauge(
      'swiftchain_mongodb_connection_ready',
      'Whether the Mongoose connection is connected.',
      mongoose.connection.readyState === 1 ? 1 : 0,
    );
    gauge(
      'swiftchain_mongodb_pool_stats_available',
      'Whether MongoDB driver pool statistics could be read from the active topology.',
      mongoPool.introspectionAvailable ? 1 : 0,
    );
    lines.push(
      '# HELP swiftchain_mongodb_pool_connections MongoDB pool connections by state.',
      '# TYPE swiftchain_mongodb_pool_connections gauge',
      'swiftchain_mongodb_pool_connections' +
        labelsToString({ state: 'total' }) +
        ' ' +
        mongoPool.total,
      'swiftchain_mongodb_pool_connections' +
        labelsToString({ state: 'available' }) +
        ' ' +
        mongoPool.available,
      'swiftchain_mongodb_pool_connections' +
        labelsToString({ state: 'in_use' }) +
        ' ' +
        Math.max(0, mongoPool.total - mongoPool.available),
    );

    let redisHealthy = 0;
    if (redisClient.status === 'ready') {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const ping = redisClient.ping().then((response) => response === 'PONG');
        const timedOut = new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), 1000);
          timeout.unref?.();
        });
        redisHealthy = (await Promise.race([ping, timedOut])) ? 1 : 0;
      } catch {
        redisHealthy = 0;
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    gauge('swiftchain_redis_healthy', 'Whether Redis responds to a PING command.', redisHealthy);

    const breakers = getAllCircuitBreakerStatuses();
    lines.push(
      '# HELP swiftchain_circuit_breaker_open Whether a named circuit breaker is open or half-open.',
      '# TYPE swiftchain_circuit_breaker_open gauge',
    );
    for (const breaker of breakers) {
      lines.push(
        'swiftchain_circuit_breaker_open' +
          labelsToString({ name: safeMetricLabel(breaker.name), state: breaker.state }) +
          ' ' +
          (breaker.state === 'closed' ? 0 : 1),
      );
    }

    let currentLagLedgers = this.indexerCurrentLagLedgers;
    let lastProcessedLedger = this.indexerLastProcessedLedger;

    try {
      const lag = await getIndexerLagSnapshot();
      gauge(
        'swiftchain_indexer_lag_available',
        'Whether indexer lag could be measured.',
        lag ? 1 : 0,
      );
      if (lag) {
        currentLagLedgers = lag.lagLedgers;
        lastProcessedLedger = Math.max(lastProcessedLedger, lag.processedLedger);
        this.indexerLagHighWaterMark = Math.max(this.indexerLagHighWaterMark, lag.lagLedgers);
        this.hasObservedIndexerLag = true;
        gauge(
          'swiftchain_indexer_lag_ledgers',
          'Number of ledgers the indexer trails the network by.',
          lag.lagLedgers,
        );
      }
    } catch {
      gauge('swiftchain_indexer_lag_available', 'Whether indexer lag could be measured.', 0);
    }

    lines.push(
      '# HELP indexer_events_processed_total Total Soroban contract events processed by the indexer.',
      '# TYPE indexer_events_processed_total counter',
    );
    for (const [eventType, value] of this.indexerEventsProcessed) {
      lines.push('indexer_events_processed_total' + labelsToString({ eventType }) + ' ' + value);
    }

    lines.push(
      '# HELP indexer_events_failed_total Total Soroban contract events that failed handler execution.',
      '# TYPE indexer_events_failed_total counter',
    );
    for (const [eventType, value] of this.indexerEventsFailed) {
      lines.push('indexer_events_failed_total' + labelsToString({ eventType }) + ' ' + value);
    }

    counter(
      'indexer_ingestion_errors_total',
      'Total indexer ingestion and RPC poll errors since process start.',
      this.indexerIngestionErrorsTotal,
    );
    gauge(
      'indexer_last_processed_ledger',
      'Highest ledger sequence processed by the event indexer.',
      lastProcessedLedger,
    );
    gauge(
      'indexer_lag_ledgers',
      'Current number of ledgers the indexer trails behind the network head.',
      this.hasObservedIndexerLag ? currentLagLedgers : 0,
    );
    gauge(
      'indexer_lag_ledgers_high_water_mark',
      'Maximum ledger lag observed by the indexer since process start.',
      this.indexerLagHighWaterMark,
    );

    const socketMetrics = socketMetricsService.getMetrics();
    gauge(
      'swiftchain_socket_connected_sockets',
      'Currently connected Socket.IO clients.',
      socketMetrics.connectedSockets,
    );
    counter(
      'swiftchain_socket_connections_total',
      'Total Socket.IO connections since process start.',
      socketMetrics.totalConnections,
    );
    counter(
      'swiftchain_socket_disconnections_total',
      'Total Socket.IO disconnections since process start.',
      socketMetrics.totalDisconnections,
    );
    counter(
      'swiftchain_socket_messages_processed_total',
      'Total Socket.IO messages processed since process start.',
      socketMetrics.messagesProcessed,
    );
    gauge(
      'swiftchain_socket_message_latency_p50_ms',
      'Socket.IO message latency p50 in milliseconds.',
      socketMetrics.messageLatencyMs.p50,
    );
    gauge(
      'swiftchain_socket_message_latency_p95_ms',
      'Socket.IO message latency p95 in milliseconds.',
      socketMetrics.messageLatencyMs.p95,
    );
    gauge(
      'swiftchain_socket_message_latency_p99_ms',
      'Socket.IO message latency p99 in milliseconds.',
      socketMetrics.messageLatencyMs.p99,
    );

    lines.push(
      '# HELP handoff_verifications_total Total handoff proof verification attempts by outcome.',
      '# TYPE handoff_verifications_total counter',
    );
    for (const outcome of PROOF_VERIFICATION_OUTCOMES) {
      lines.push(
        'handoff_verifications_total' +
          labelsToString({ outcome }) +
          ' ' +
          (this.handoffVerificationsTotal.get(outcome) ?? 0),
      );
    }

    lines.push(
      '# HELP handoff_token_lifetime_seconds Lifetime of handoff QR tokens at verification time in seconds.',
      '# TYPE handoff_token_lifetime_seconds histogram',
    );
    TOKEN_LIFETIME_BUCKETS_SECONDS.forEach((boundary, index) => {
      lines.push(
        'handoff_token_lifetime_seconds_bucket' +
          labelsToString({ le: boundary }) +
          ' ' +
          this.handoffTokenLifetimeHistogram.bucketCounts[index],
      );
    });
    lines.push(
      'handoff_token_lifetime_seconds_bucket' +
        labelsToString({ le: '+Inf' }) +
        ' ' +
        this.handoffTokenLifetimeHistogram.count,
      'handoff_token_lifetime_seconds_sum ' + this.handoffTokenLifetimeHistogram.sumSeconds,
      'handoff_token_lifetime_seconds_count ' + this.handoffTokenLifetimeHistogram.count,
    );

    counter(
      'qr_v1_legacy_used_total',
      'Total legacy v1 QR tokens accepted during v2 migration.',
      this.qrV1LegacyUsedTotal,
    );
    lines.push('# HELP escrow_verify_duration_seconds Escrow verification latency by network.', '# TYPE escrow_verify_duration_seconds histogram');
    for (const [network, histogram] of this.escrowVerifyDuration) {
      LATENCY_BUCKETS_SECONDS.forEach((boundary, index) => lines.push(`escrow_verify_duration_seconds_bucket${labelsToString({ network, le: boundary })} ${histogram.bucketCounts[index]}`));
      lines.push(`escrow_verify_duration_seconds_bucket${labelsToString({ network, le: '+Inf' })} ${histogram.count}`);
      lines.push(`escrow_verify_duration_seconds_sum${labelsToString({ network })} ${histogram.sumSeconds}`);
      lines.push(`escrow_verify_duration_seconds_count${labelsToString({ network })} ${histogram.count}`);
    }
    lines.push('# HELP escrow_verify_result_total Escrow verification outcomes.', '# TYPE escrow_verify_result_total counter');
    for (const [key, value] of this.escrowVerifyResults) {
      const [network, result] = key.split(':');
      lines.push(`escrow_verify_result_total${labelsToString({ network, result })} ${value}`);
    }
    lines.push('# HELP escrow_verification_events_total Webhook verification events emitted.', '# TYPE escrow_verification_events_total counter');
    for (const [event, value] of this.escrowVerificationEvents) lines.push(`escrow_verification_events_total${labelsToString({ event })} ${value}`);
    gauge('escrow_reconciliation_runs_total', 'Completed escrow reconciliation runs.', this.reconciliationRunsTotal);
    counter('escrow_reconciliation_skipped_total', 'Reconciliation runs skipped due to overlap.', this.reconciliationSkippedTotal);
    gauge('escrow_reconciliation_duration_seconds_total', 'Cumulative reconciliation runtime.', this.reconciliationDurationSeconds);
    gauge('escrow_reconciliation_lag_seconds', 'Maximum observed reconciliation scheduling lag.', this.reconciliationLagSeconds);

    return lines.join('\n') + '\n';
  }
}

export const prometheusMetricsService = new PrometheusMetricsService();
export default prometheusMetricsService;
