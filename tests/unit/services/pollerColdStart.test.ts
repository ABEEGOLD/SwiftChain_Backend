import { clampColdStartLedger } from '../../../src/services/eventPoller';
import { RpcCycleBudget, RpcTimeoutError } from '../../../src/services/providers/rpcTimeoutBudget';
import { indexerLogFields } from '../../../src/utils/indexerLog';

describe('indexer cold-start resilience', () => {
  it('uses the configured initial ledger when it is below the network head', () => {
    expect(clampColdStartLedger(100, 150)).toBe(100);
  });

  it('clamps a future initial ledger to the current network head', () => {
    expect(clampColdStartLedger(200, 150)).toBe(150);
  });

  it('keeps correlation and event ids stable in structured log fields', () => {
    expect(indexerLogFields({ correlationId: 'cycle-1', eventId: 'event-1' })).toMatchObject({
      correlationId: 'cycle-1',
      eventId: 'event-1',
    });
  });

  it('classifies per-call deadline exhaustion as retryable', async () => {
    const budget = new RpcCycleBudget(100, 5);
    await expect(
      budget.run('getEvents', () => new Promise((resolve) => setTimeout(resolve, 20))),
    ).rejects.toMatchObject<RpcTimeoutError>({
      name: 'RpcTimeoutError',
      kind: 'call_timeout',
      retryable: true,
    });
  });
});
