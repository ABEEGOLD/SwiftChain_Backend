import { StatusCodes } from 'http-status-codes';
import { Request, Response, NextFunction } from 'express';
import AuditLog from '../../../src/models/AuditLog';
import prometheusMetricsService from '../../../src/services/prometheusMetricsService';
import { getAdminProofMetrics } from '../../../src/controllers/metricsController';

describe('Proof verification health metrics', () => {
  beforeEach(() => {
    prometheusMetricsService.resetHandoffMetrics();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('increments Prometheus counters per outcome and token lifetime histogram', async () => {
    prometheusMetricsService.recordHandoffVerification('success', 12.5);
    prometheusMetricsService.recordHandoffVerification('forged', 3.2);
    prometheusMetricsService.recordHandoffVerification('expired', 1850);
    prometheusMetricsService.recordHandoffVerification('reused', 45);
    prometheusMetricsService.recordHandoffVerification('malformed');
    prometheusMetricsService.recordHandoffVerification('network-failure', 1.1);
    prometheusMetricsService.recordQrV1LegacyUsed();

    const snapshot = prometheusMetricsService.getHandoffMetricsSnapshot();
    expect(snapshot.verificationsTotal).toEqual({
      success: 1,
      forged: 1,
      expired: 1,
      reused: 1,
      malformed: 1,
      'network-failure': 1,
    });
    expect(snapshot.tokenLifetimeCount).toBe(5);
    expect(snapshot.qrV1LegacyUsedTotal).toBe(1);

    const rendered = await prometheusMetricsService.render();
    expect(rendered).toContain('handoff_verifications_total{outcome="success"} 1');
    expect(rendered).toContain('handoff_verifications_total{outcome="forged"} 1');
    expect(rendered).toContain('handoff_verifications_total{outcome="expired"} 1');
    expect(rendered).toContain('handoff_verifications_total{outcome="reused"} 1');
    expect(rendered).toContain('handoff_verifications_total{outcome="malformed"} 1');
    expect(rendered).toContain('handoff_verifications_total{outcome="network-failure"} 1');
    expect(rendered).toContain('handoff_token_lifetime_seconds_count 5');
    expect(rendered).toContain('qr_v1_legacy_used_total 1');
  });

  it('aggregates admin proof-metrics summary from AuditLog records', async () => {
    const now = new Date();
    const mockRecords = [
      { meta: { tokenOutcome: 'verified' }, createdAt: now },
      { meta: { tokenOutcome: 'success' }, createdAt: now },
      { meta: { tokenOutcome: 'expired' }, createdAt: now },
      { meta: { tokenOutcome: 'expired' }, createdAt: now },
      { meta: { tokenOutcome: 'forged' }, createdAt: now },
    ];

    jest.spyOn(AuditLog, 'find').mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(mockRecords),
    } as unknown as ReturnType<typeof AuditLog.find>);

    const summary = await prometheusMetricsService.getProofVerificationSummary('24h');
    expect(summary.interval).toBe('24h');
    expect(summary.total).toBe(5);
    expect(summary.outcomes.success).toBe(2);
    expect(summary.outcomes.expired).toBe(2);
    expect(summary.outcomes.forged).toBe(1);
    expect(summary.successRate).toBe(40);
    expect(summary.failureRate).toBe(60);
    expect(summary.topFailureReasons[0]).toMatchObject({ reason: 'expired', count: 2 });
  });

  it('rejects invalid interval query parameter in getAdminProofMetrics', async () => {
    const req = { query: { interval: '99y' } } as unknown as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response;
    const next = jest.fn() as NextFunction;

    await getAdminProofMetrics(req, res, next);
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: StatusCodes.BAD_REQUEST }),
    );
  });
});
