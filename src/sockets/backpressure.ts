import env from '../config/env';
import logger from '../config/logger';
import socketMetricsService from '../services/socketMetricsService';

/**
 * Escalating backpressure policy states for a single socket connection.
 */
export type BackpressureState = 'normal' | 'buffering' | 'backoff' | 'disconnected';

/**
 * Typed disconnect reason emitted when a slow consumer exceeds backpressure limits.
 */
export const SLOW_CONSUMER_DISCONNECT_REASON = 'SLOW_CONSUMER_BACKPRESSURE' as const;
export type BackpressureDisconnectReason = typeof SLOW_CONSUMER_DISCONNECT_REASON;

export interface BackpressureThresholds {
  /** Backlog count at or above which buffering begins. */
  highWatermark: number;
  /** Backlog count at or below which a connection recovers to `normal`. */
  lowWatermark: number;
  /** Maximum buffered frames per connection before dropping/backing off. */
  bufferMax: number;
  /** Latency (ms) at or above which the consumer is treated as slow. */
  latencyThresholdMs: number;
  /** Consecutive drops in `backoff` before disconnecting the slow consumer. */
  disconnectDropThreshold: number;
}

export interface BufferedFrame {
  eventName: string;
  payload: unknown;
  queuedAt: number;
}

export interface ConnectionBackpressureSnapshot {
  socketId: string;
  state: BackpressureState;
  backlog: number;
  latencyMs: number;
  bufferedCount: number;
  droppedCount: number;
  consecutiveDrops: number;
}

export type DispatchOutcome = 'sent' | 'buffered' | 'dropped' | 'disconnected';

interface ConnectionBackpressureEntry {
  socketId: string;
  state: BackpressureState;
  backlog: number;
  latencyMs: number;
  buffer: BufferedFrame[];
  droppedCount: number;
  consecutiveDrops: number;
  onDisconnect?: (reason: BackpressureDisconnectReason) => void;
}

/**
 * Per-connection backpressure controller for Socket.IO consumers.
 *
 * Escalation policy (per connection, never affecting other subscribers):
 *   1. `normal`: send immediately.
 *   2. `buffering`: when send backlog >= `highWatermark` or latency >= `latencyThresholdMs`,
 *      buffer up to `bufferMax` frames.
 *   3. `backoff`: once the buffer reaches `bufferMax`, drop incoming topic frames,
 *      log backpressure events, and record per-connection drop metrics.
 *   4. `disconnected`: if consecutive drops reach `disconnectDropThreshold`, disconnect
 *      only the slow consumer with `SLOW_CONSUMER_BACKPRESSURE`.
 *
 * Clean recovery: when backlog drops to <= `lowWatermark` and latency < `latencyThresholdMs`,
 * buffered frames are flushed in order and the connection returns to `normal`.
 */
export class BackpressureManager {
  private readonly connections = new Map<string, ConnectionBackpressureEntry>();
  private thresholds: BackpressureThresholds;

  constructor(thresholds?: Partial<BackpressureThresholds>) {
    this.thresholds = {
      highWatermark: thresholds?.highWatermark ?? env.SOCKET_BACKPRESSURE_HIGH_WATERMARK,
      lowWatermark: thresholds?.lowWatermark ?? env.SOCKET_BACKPRESSURE_LOW_WATERMARK,
      bufferMax: thresholds?.bufferMax ?? env.SOCKET_BACKPRESSURE_BUFFER_MAX,
      latencyThresholdMs: thresholds?.latencyThresholdMs ?? env.SOCKET_BACKPRESSURE_LATENCY_MS,
      disconnectDropThreshold:
        thresholds?.disconnectDropThreshold ?? env.SOCKET_BACKPRESSURE_DISCONNECT_DROPS,
    };
  }

  public getThresholds(): BackpressureThresholds {
    return { ...this.thresholds };
  }

  public registerConnection(
    socketId: string,
    onDisconnect?: (reason: BackpressureDisconnectReason) => void,
  ): void {
    this.connections.set(socketId, {
      socketId,
      state: 'normal',
      backlog: 0,
      latencyMs: 0,
      buffer: [],
      droppedCount: 0,
      consecutiveDrops: 0,
      onDisconnect,
    });
  }

  public unregisterConnection(socketId: string): void {
    this.connections.delete(socketId);
  }

  public clear(): void {
    this.connections.clear();
  }

  /**
   * Update the observed send backlog for a connection and evaluate recovery/escalation.
   */
  public setBacklog(
    socketId: string,
    backlog: number,
    flushEmit?: (frame: BufferedFrame) => void,
  ): BackpressureState | undefined {
    const entry = this.connections.get(socketId);
    if (!entry) return undefined;

    entry.backlog = Math.max(0, Math.floor(backlog));
    this.evaluateState(entry, flushEmit);
    return entry.state;
  }

  /**
   * Record an observed latency sample (e.g. from pong or send ack) for a connection.
   */
  public recordLatency(
    socketId: string,
    latencyMs: number,
    flushEmit?: (frame: BufferedFrame) => void,
  ): BackpressureState | undefined {
    const entry = this.connections.get(socketId);
    if (!entry || !Number.isFinite(latencyMs) || latencyMs < 0) {
      return entry?.state;
    }

    entry.latencyMs = latencyMs;
    this.evaluateState(entry, flushEmit);
    return entry.state;
  }

  /**
   * Dispatch a frame through the per-connection backpressure policy.
   */
  public dispatch(
    socketId: string,
    eventName: string,
    payload: unknown,
    emitFn: (eventName: string, payload: unknown) => void,
  ): DispatchOutcome {
    const entry = this.connections.get(socketId);
    if (!entry) {
      emitFn(eventName, payload);
      return 'sent';
    }

    if (entry.state === 'disconnected') {
      return 'disconnected';
    }

    // Re-evaluate before dispatch in case latency/backlog recovered
    this.evaluateState(entry, (buffered) => emitFn(buffered.eventName, buffered.payload));

    if (entry.state === 'normal' && !this.isPressured(entry)) {
      emitFn(eventName, payload);
      return 'sent';
    }

    // Connection is under pressure: escalate to buffering if currently normal
    if (entry.state === 'normal') {
      entry.state = 'buffering';
      logger.warn(`[Backpressure] Connection entering buffering state socketId=${socketId}`, {
        backlog: entry.backlog,
        latencyMs: entry.latencyMs,
      });
    }

    // While in buffering, try to buffer up to bufferMax
    if (entry.state === 'buffering' && entry.buffer.length < this.thresholds.bufferMax) {
      entry.buffer.push({ eventName, payload, queuedAt: Date.now() });
      return 'buffered';
    }

    // Buffer full or already in backoff: drop frame and escalate
    if (entry.state !== 'backoff') {
      entry.state = 'backoff';
      logger.warn(
        `[Backpressure] Buffer saturated; backing off topic delivery socketId=${socketId}`,
        {
          bufferSize: entry.buffer.length,
          backlog: entry.backlog,
          latencyMs: entry.latencyMs,
        },
      );
    }

    entry.droppedCount += 1;
    entry.consecutiveDrops += 1;
    socketMetricsService.recordBackpressureDrop(socketId);

    if (entry.consecutiveDrops >= this.thresholds.disconnectDropThreshold) {
      entry.state = 'disconnected';
      socketMetricsService.recordBackpressureDisconnect(socketId);
      logger.error(
        `[Backpressure] Disconnecting slow consumer socketId=${socketId} reason=${SLOW_CONSUMER_DISCONNECT_REASON}`,
        {
          droppedCount: entry.droppedCount,
          consecutiveDrops: entry.consecutiveDrops,
          backlog: entry.backlog,
          latencyMs: entry.latencyMs,
        },
      );
      entry.onDisconnect?.(SLOW_CONSUMER_DISCONNECT_REASON);
      return 'disconnected';
    }

    return 'dropped';
  }

  public getConnectionSnapshot(socketId: string): ConnectionBackpressureSnapshot | undefined {
    const entry = this.connections.get(socketId);
    if (!entry) return undefined;
    return {
      socketId: entry.socketId,
      state: entry.state,
      backlog: entry.backlog,
      latencyMs: entry.latencyMs,
      bufferedCount: entry.buffer.length,
      droppedCount: entry.droppedCount,
      consecutiveDrops: entry.consecutiveDrops,
    };
  }

  private isPressured(entry: ConnectionBackpressureEntry): boolean {
    return (
      entry.backlog >= this.thresholds.highWatermark ||
      entry.latencyMs >= this.thresholds.latencyThresholdMs
    );
  }

  private isRecovered(entry: ConnectionBackpressureEntry): boolean {
    return (
      entry.backlog <= this.thresholds.lowWatermark &&
      entry.latencyMs < this.thresholds.latencyThresholdMs
    );
  }

  private evaluateState(
    entry: ConnectionBackpressureEntry,
    flushEmit?: (frame: BufferedFrame) => void,
  ): void {
    if (entry.state === 'disconnected') {
      return;
    }

    if (entry.state === 'normal') {
      if (this.isPressured(entry)) {
        entry.state = 'buffering';
        logger.warn(
          `[Backpressure] Connection entering buffering state socketId=${entry.socketId}`,
          {
            backlog: entry.backlog,
            latencyMs: entry.latencyMs,
          },
        );
      }
      return;
    }

    // In buffering or backoff: check for clean recovery
    if (this.isRecovered(entry)) {
      const bufferedCount = entry.buffer.length;
      if (flushEmit && bufferedCount > 0) {
        const toFlush = entry.buffer.splice(0, bufferedCount);
        for (const frame of toFlush) {
          flushEmit(frame);
        }
      }
      entry.consecutiveDrops = 0;
      entry.state = 'normal';
      logger.info(
        `[Backpressure] Connection recovered to normal state socketId=${entry.socketId}`,
        {
          flushedFrames: bufferedCount,
          backlog: entry.backlog,
          latencyMs: entry.latencyMs,
        },
      );
    }
  }
}

export const backpressureManager = new BackpressureManager();
export default backpressureManager;
