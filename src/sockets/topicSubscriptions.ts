import { z } from 'zod';
import env from '../config/env';
import logger from '../config/logger';
import { ContractEventFrame, ContractEventUpdatedFrame, EVENT_FAMILIES } from './eventContracts';
import { eventPayloadSchemas } from '../validators/eventSchemas';

/**
 * Valid event types that a client can subscribe to:
 * any specific contract event name (e.g. `escrow_released`) or event family (e.g. `escrow`).
 */
const KNOWN_EVENT_NAMES = new Set<string>([
  ...EVENT_FAMILIES,
  ...Object.values(eventPayloadSchemas).flatMap((topics) => Object.keys(topics)),
]);

export const topicSpecSchema = z.object({
  eventType: z
    .string()
    .trim()
    .min(1, 'eventType must be a non-empty string')
    .refine((val) => KNOWN_EVENT_NAMES.has(val), {
      message: 'Unsupported eventType; must be a known contract event name or family',
    }),
  contractId: z
    .string()
    .trim()
    .min(1, 'contractId must be a non-empty string when provided')
    .optional(),
});

export type TopicSpec = z.infer<typeof topicSpecSchema>;

export type TopicSubscribePayload =
  | TopicSpec
  | TopicSpec[]
  | {
      topics: TopicSpec[];
    };

export interface TopicSubscriptionError {
  index: number;
  spec: unknown;
  code: 'INVALID_TOPIC_SPEC' | 'TOPIC_BUDGET_EXCEEDED';
  message: string;
}

export interface TopicSubscriptionAck {
  success: boolean;
  subscriptions: TopicSpec[];
  errors: TopicSubscriptionError[];
}

function buildTopicKey(spec: TopicSpec): string {
  return `${spec.eventType}::${spec.contractId ?? '*'}`;
}

function normalizePayloadSpecs(payload: unknown): {
  rawSpecs: unknown[];
  malformedPayload: boolean;
} {
  if (Array.isArray(payload)) {
    return { rawSpecs: payload, malformedPayload: false };
  }
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.topics)) {
      return { rawSpecs: record.topics, malformedPayload: false };
    }
    if ('eventType' in record || 'contractId' in record) {
      return { rawSpecs: [record], malformedPayload: false };
    }
  }
  return { rawSpecs: [], malformedPayload: true };
}

/**
 * Per-connection topic subscription registry with validation, budget enforcement,
 * and pre-fan-out frame matching.
 */
export class TopicSubscriptionManager {
  private readonly subscriptionsBySocket = new Map<string, Map<string, TopicSpec>>();
  private readonly maxTopicsPerConnection: number;

  constructor(maxTopicsPerConnection?: number) {
    this.maxTopicsPerConnection = maxTopicsPerConnection ?? env.SOCKET_MAX_TOPIC_SUBSCRIPTIONS;
  }

  public getMaxTopicsPerConnection(): number {
    return this.maxTopicsPerConnection;
  }

  public subscribe(socketId: string, payload: unknown): TopicSubscriptionAck {
    const { rawSpecs, malformedPayload } = normalizePayloadSpecs(payload);
    const current = this.getOrCreateMap(socketId);
    const errors: TopicSubscriptionError[] = [];

    if (malformedPayload || rawSpecs.length === 0) {
      errors.push({
        index: 0,
        spec: payload,
        code: 'INVALID_TOPIC_SPEC',
        message: 'Expected a topic spec or non-empty topics array',
      });
      return {
        success: false,
        subscriptions: this.getSubscriptions(socketId),
        errors,
      };
    }

    for (let i = 0; i < rawSpecs.length; i += 1) {
      const parsed = topicSpecSchema.safeParse(rawSpecs[i]);
      if (!parsed.success) {
        errors.push({
          index: i,
          spec: rawSpecs[i],
          code: 'INVALID_TOPIC_SPEC',
          message: parsed.error.issues.map((issue) => issue.message).join('; '),
        });
        continue;
      }

      const normalized: TopicSpec = {
        eventType: parsed.data.eventType,
        ...(parsed.data.contractId ? { contractId: parsed.data.contractId } : {}),
      };
      const key = buildTopicKey(normalized);

      if (!current.has(key) && current.size >= this.maxTopicsPerConnection) {
        errors.push({
          index: i,
          spec: rawSpecs[i],
          code: 'TOPIC_BUDGET_EXCEEDED',
          message: `Per-connection topic subscription budget (${this.maxTopicsPerConnection}) exceeded`,
        });
        continue;
      }

      current.set(key, normalized);
    }

    logger.debug('[TopicSubscriptions] Updated subscriptions', {
      socketId,
      count: current.size,
      errorCount: errors.length,
    });

    return {
      success: errors.length === 0,
      subscriptions: this.getSubscriptions(socketId),
      errors,
    };
  }

  public unsubscribe(socketId: string, payload: unknown): TopicSubscriptionAck {
    const { rawSpecs, malformedPayload } = normalizePayloadSpecs(payload);
    const current = this.subscriptionsBySocket.get(socketId);
    const errors: TopicSubscriptionError[] = [];

    if (malformedPayload || rawSpecs.length === 0) {
      errors.push({
        index: 0,
        spec: payload,
        code: 'INVALID_TOPIC_SPEC',
        message: 'Expected a topic spec or non-empty topics array',
      });
      return {
        success: false,
        subscriptions: this.getSubscriptions(socketId),
        errors,
      };
    }

    for (let i = 0; i < rawSpecs.length; i += 1) {
      const parsed = topicSpecSchema.safeParse(rawSpecs[i]);
      if (!parsed.success) {
        errors.push({
          index: i,
          spec: rawSpecs[i],
          code: 'INVALID_TOPIC_SPEC',
          message: parsed.error.issues.map((issue) => issue.message).join('; '),
        });
        continue;
      }

      if (current) {
        const key = buildTopicKey({
          eventType: parsed.data.eventType,
          ...(parsed.data.contractId ? { contractId: parsed.data.contractId } : {}),
        });
        current.delete(key);
      }
    }

    if (current && current.size === 0) {
      this.subscriptionsBySocket.delete(socketId);
    }

    return {
      success: errors.length === 0,
      subscriptions: this.getSubscriptions(socketId),
      errors,
    };
  }

  public getSubscriptions(socketId: string): TopicSpec[] {
    const current = this.subscriptionsBySocket.get(socketId);
    if (!current) return [];
    return [...current.values()].map((spec) => ({ ...spec }));
  }

  public clearSocket(socketId: string): void {
    this.subscriptionsBySocket.delete(socketId);
  }

  public clear(): void {
    this.subscriptionsBySocket.clear();
  }

  /**
   * Return whether a frame should be delivered to `socketId`.
   * Connections without active topic filters receive the full room stream.
   */
  public matchesTopicFilter(
    socketId: string,
    frame: Pick<ContractEventFrame | ContractEventUpdatedFrame, 'eventName' | 'family' | 'proof'>,
  ): boolean {
    const current = this.subscriptionsBySocket.get(socketId);
    if (!current || current.size === 0) {
      return true;
    }

    for (const spec of current.values()) {
      const eventMatches = spec.eventType === frame.eventName || spec.eventType === frame.family;
      if (!eventMatches) {
        continue;
      }
      if (spec.contractId && frame.proof.contractId !== spec.contractId) {
        continue;
      }
      return true;
    }

    return false;
  }

  private getOrCreateMap(socketId: string): Map<string, TopicSpec> {
    let map = this.subscriptionsBySocket.get(socketId);
    if (!map) {
      map = new Map<string, TopicSpec>();
      this.subscriptionsBySocket.set(socketId, map);
    }
    return map;
  }
}

export const topicSubscriptionManager = new TopicSubscriptionManager();
export default topicSubscriptionManager;
