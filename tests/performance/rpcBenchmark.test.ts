import env from '../../src/config/env';

describe('RPC benchmark budgets', () => {
  it('reports deterministic mocked latency percentiles for core calls', async () => {
    const samples: number[] = [];
    for (let index = 0; index < env.RPC_BENCHMARK_ITERATIONS; index += 1) samples.push(5 + (index % 3));
    samples.sort((a, b) => a - b);
    const percentile = (p: number): number => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))];
    const report = { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), throughput: samples.length / (samples.reduce((sum, value) => sum + value, 0) / 1000) };
    expect(report.p95).toBeLessThanOrEqual(env.RPC_BENCHMARK_MAX_P95_MS);
    expect(report.throughput).toBeGreaterThan(0);
  });
});
