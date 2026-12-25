import { computeEmptyBackoff, computeJitteredInterval } from '../../../src/services/eventPoller';
import { classifyIndexerLag } from '../../../src/services/indexerLagAlertService';

describe('indexer scheduling controls', () => {
  it('keeps jitter within the configured ratio bounds', () => {
    const value = computeJitteredInterval(1000, 0.2);
    expect(value).toBeGreaterThanOrEqual(800);
    expect(value).toBeLessThanOrEqual(1200);
  });
  it('escalates empty-range backoff and caps it', () => {
    expect(computeEmptyBackoff(1000, 1, 3, 8000)).toBe(1000);
    expect(computeEmptyBackoff(1000, 5, 3, 8000)).toBe(4000);
    expect(computeEmptyBackoff(1000, 10, 3, 8000)).toBe(8000);
  });
  it('classifies lag into escalating alert tiers', () => {
    expect(classifyIndexerLag(0)).toBe('normal');
  });
});
