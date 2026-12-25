import {
  BackpressureManager,
  SLOW_CONSUMER_DISCONNECT_REASON,
} from '../../../src/sockets/backpressure';
import socketMetricsService from '../../../src/services/socketMetricsService';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('BackpressureManager (Issue #403)', () => {
  let manager: BackpressureManager;

  beforeEach(() => {
    socketMetricsService.reset();
    manager = new BackpressureManager({
      highWatermark: 5,
      lowWatermark: 2,
      bufferMax: 2,
      latencyThresholdMs: 500,
      disconnectDropThreshold: 3,
    });
  });

  it('escalates buffering -> backoff -> disconnect for slow consumer without affecting others', () => {
    const slowDisconnect = jest.fn();
    const fastDisconnect = jest.fn();
    const slowEmits: unknown[] = [];
    const fastEmits: unknown[] = [];

    manager.registerConnection('slow-1', slowDisconnect);
    manager.registerConnection('fast-1', fastDisconnect);

    // Fast consumer stays normal
    expect(
      manager.dispatch('fast-1', 'contract_event', { id: 'f1' }, (_, p) => fastEmits.push(p)),
    ).toBe('sent');
    expect(fastEmits).toHaveLength(1);

    // Slow consumer hits high watermark -> buffers up to bufferMax (2)
    manager.setBacklog('slow-1', 5);
    expect(
      manager.dispatch('slow-1', 'contract_event', { id: 's1' }, (_, p) => slowEmits.push(p)),
    ).toBe('buffered');
    expect(
      manager.dispatch('slow-1', 'contract_event', { id: 's2' }, (_, p) => slowEmits.push(p)),
    ).toBe('buffered');
    expect(slowEmits).toHaveLength(0);

    // Buffer full -> backoff & drop (1, 2) then disconnect on 3rd consecutive drop
    expect(
      manager.dispatch('slow-1', 'contract_event', { id: 's3' }, (_, p) => slowEmits.push(p)),
    ).toBe('dropped');
    expect(
      manager.dispatch('slow-1', 'contract_event', { id: 's4' }, (_, p) => slowEmits.push(p)),
    ).toBe('dropped');
    expect(
      manager.dispatch('slow-1', 'contract_event', { id: 's5' }, (_, p) => slowEmits.push(p)),
    ).toBe('disconnected');

    expect(slowDisconnect).toHaveBeenCalledWith(SLOW_CONSUMER_DISCONNECT_REASON);
    expect(fastDisconnect).not.toHaveBeenCalled();

    const metrics = socketMetricsService.getMetrics();
    expect(metrics.backpressure.totalDrops).toBe(3);
    expect(metrics.backpressure.totalDisconnects).toBe(1);
    expect(metrics.backpressure.dropsByConnection['slow-1']).toBe(3);
  });

  it('recovers cleanly to normal and flushes buffered frames when backlog/latency drop', () => {
    const flushed: unknown[] = [];
    manager.registerConnection('sock-rec');

    manager.recordLatency('sock-rec', 600);
    expect(
      manager.dispatch('sock-rec', 'contract_event', { id: 'b1' }, (_, p) => flushed.push(p)),
    ).toBe('buffered');
    expect(
      manager.dispatch('sock-rec', 'contract_event', { id: 'b2' }, (_, p) => flushed.push(p)),
    ).toBe('buffered');
    expect(flushed).toHaveLength(0);

    // Latency recovers below threshold and backlog <= lowWatermark
    manager.recordLatency('sock-rec', 50, (frame) => flushed.push(frame.payload));
    expect(flushed).toEqual([{ id: 'b1' }, { id: 'b2' }]);
    expect(manager.getConnectionSnapshot('sock-rec')?.state).toBe('normal');
  });
});
