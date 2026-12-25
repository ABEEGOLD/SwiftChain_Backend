import { Socket } from 'socket.io';
import type { EscrowVerificationProof } from '../interfaces/escrowVerification';
import type { ContractEventFrame, ContractEventUpdatedFrame } from './eventContracts';
import type { TopicSubscribePayload, TopicSubscriptionAck } from './topicSubscriptions';
import type { IssuedFeedCursor, ReplayFromCursorResult } from '../services/eventFeedService';

/**
 * Payload broadcast to a delivery room when the escrow indexer confirms a
 * status change on-chain (see `emitDeliveryStatusUpdated`).
 */
export interface DeliveryStatusUpdatedPayload {
  /** Stellar contract id whose event carried the status change (absent for off-chain milestones). */
  contractId?: string;
  /** Delivery the status change applies to. */
  deliveryId: string;
  /** New canonical status (see `DeliveryStatus`). */
  status: string;
  /** Milestone name, present when raised by `emitMilestone`. */
  event?: string;
  /** Per-delivery ordering number of the milestone. */
  seq?: number;
  /** ISO timestamp the milestone occurred. */
  occurredAt?: string;
}

/** Proof broadcast only to the delivery room and its participant notification rooms. */
export interface EscrowLifecycleSocketPayload {
  deliveryId: string;
  escrowId: string;
  status: 'locked' | 'released';
  proof: EscrowVerificationProof;
  stale: boolean;
}

export interface HandoffEventPayload {
  deliveryId: string;
  event: 'handoff.verified' | 'handoff.failed';
  outcome: 'verified' | 'failed';
  reason?: string;
  proofReference?: string;
  verificationReference?: string;
  handoffTokenHash?: string;
  occurredAt: string;
}

/**
 * Metadata stored for each active socket connection.
 */
export interface SocketConnectionMeta {
  /** Unique socket identifier */
  socketId: string;
  /** Optional authenticated user ID */
  userId?: string;
  /** Timestamp when the connection was established (ms since epoch) */
  connectedAt: number;
  /** Timestamp of the last successful pong received (ms since epoch) */
  lastPongAt: number;
  /** Number of consecutive missed pongs */
  missedPongs: number;
  /** Rooms the socket is currently a member of */
  rooms: string[];
  /** Optional JWT expiration timestamp (ms since epoch) */
  tokenExp?: number;
}

/**
 * Payload emitted with the `ping` event.
 */
export interface PingPayload {
  timestamp: number;
}

/**
 * Payload emitted with the `pong` event.
 */
export interface PongPayload {
  timestamp: number;
  latency?: number;
}

/**
 * Payload emitted on `disconnect` events.
 */
export interface DisconnectPayload {
  socketId: string;
  userId?: string;
  reason: string;
  connectedDurationMs: number;
}

/**
 * Payload emitted on `auth_expired` when the server detects an expired
 * or invalid JWT during an active socket session.
 */
export interface AuthExpiredPayload {
  message: string;
  gracePeriodMs: number;
}

/**
 * Payload sent by the client on `auth_refresh` with a new JWT token.
 */
export interface RefreshTokenPayload {
  /** New JWT token. */
  token: string;
}

export interface AuthRefreshPayload {
  token: string;
}

/**
 * Acknowledgement emitted back on `auth_refresh_ack`.
 */
export interface AuthRefreshAckPayload {
  success: boolean;
  error?: string;
}

// ─── Offline sync types ───────────────────────────────────────────────────────

/**
 * A single buffered location point captured while the driver was offline.
 */
export interface OfflineLocationPoint {
  /** Client-side timestamp (ms since epoch) at which the fix was taken. */
  capturedAt: number;
  /** Latitude in decimal degrees. */
  lat: number;
  /** Longitude in decimal degrees. */
  lng: number;
  /** Optional delivery the driver was working on at capture time. */
  deliveryId?: string;
}

/**
 * Payload sent by a driver on the `location:sync` event upon reconnection.
 */
export interface LocationSyncPayload {
  /**
   * Ordered array of location points buffered offline.
   * The service will deduplicate and process them in chronological order.
   */
  updates: OfflineLocationPoint[];
}

/**
 * Per-item result within a sync acknowledgement.
 */
export interface SyncItemResult {
  capturedAt: number;
  status: 'saved' | 'duplicate' | 'invalid' | 'error';
  /** Populated when status === 'error' or 'invalid'. */
  reason?: string;
}

/**
 * Acknowledgement payload emitted back on `location:sync_ack`.
 */
export interface LocationSyncAck {
  /** ISO timestamp of when the server processed the batch. */
  processedAt: string;
  /** Total number of points received. */
  received: number;
  /** Number of points successfully persisted. */
  saved: number;
  /** Number of duplicate points skipped. */
  duplicates: number;
  /** Number of points that failed validation or persistence. */
  failed: number;
  /** Per-item results for full client-side reconciliation. */
  results: SyncItemResult[];
}

// ─── Real-time location broadcast types ──────────────────────────────────────

/**
 * Payload sent by a driver on the `driver_location_update` event.
 * Carries a live GPS fix tied to a specific delivery.
 */
export interface DriverLocationUpdatePayload {
  /** MongoDB ObjectId string of the delivery this update belongs to. */
  deliveryId: string;
  /** Latitude in decimal degrees (-90 to +90). */
  lat: number;
  /** Longitude in decimal degrees (-180 to +180). */
  lng: number;
  /**
   * Client-side timestamp (ms since epoch) at which the fix was captured.
   * Defaults to server receive time if omitted.
   */
  capturedAt?: number;
}

/**
 * Payload broadcast to all subscribers of a delivery room on
 * the `location:update` event.
 */
export interface LocationBroadcastPayload {
  /** MongoDB ObjectId string of the delivery being tracked. */
  deliveryId: string;
  /** Driver's MongoDB ObjectId string. */
  driverId: string;
  /** Latitude at time of fix. */
  lat: number;
  /** Longitude at time of fix. */
  lng: number;
  /** Client-side timestamp (ms since epoch). */
  capturedAt: number;
  /** ISO timestamp of when the server received and persisted the update. */
  receivedAt: string;
}

/**
 * Acknowledgement sent back to the driver after a live update is processed.
 */
export interface LocationUpdateAck {
  /** Whether the update was successfully persisted. */
  success: boolean;
  /** The persisted location record's MongoDB _id (for client reconciliation). */
  locationId?: string;
  /** Error message when success === false. */
  error?: string;
  /** True if the update was rejected as a duplicate. */
  isDuplicate?: boolean;
  /** True if the update was rejected as stale (older than last processed). */
  isStale?: boolean;
}

/**
 * Events that the server emits to clients.
 */
export interface ServerToClientEvents {
  ping: (payload: PingPayload) => void;
  disconnect_notice: (payload: DisconnectPayload) => void;
  location_sync_ack: (payload: LocationSyncAck) => void;
  /** Broadcast to all clients in a delivery room when the driver moves. */
  'location:update': (payload: LocationBroadcastPayload) => void;
  /** Ack sent back to the driver after a live location update is processed. */
  location_update_ack: (payload: LocationUpdateAck) => void;
  /** Notify client that authentication token has expired */
  auth_expired: (payload?: AuthExpiredPayload) => void;
  /** Acknowledge a client's token refresh attempt */
  auth_refresh_ack: (payload: AuthRefreshAckPayload) => void;
  /** Push a chain-confirmed delivery status change to a delivery room. */
  delivery_status_updated: (payload: DeliveryStatusUpdatedPayload) => void;
  /** Push an indexer-confirmed escrow lock to delivery participants. */
  escrow_locked: (payload: EscrowLifecycleSocketPayload) => void;
  /** Push an indexer-confirmed escrow release to delivery participants. */
  escrow_released: (payload: EscrowLifecycleSocketPayload) => void;
  handoff_event: (payload: HandoffEventPayload) => void;
  /** Live decoded Soroban contract event with proof and confirmation metadata. */
  contract_event: (payload: ContractEventFrame) => void;
  /** Confirmation-count / verdict update for a previously emitted contract event. */
  contract_event_updated: (payload: ContractEventUpdatedFrame) => void;
  /** Acknowledgement for topic `subscribe` requests. */
  subscribe_ack: (payload: TopicSubscriptionAck) => void;
  /** Acknowledgement for topic `unsubscribe` requests. */
  unsubscribe_ack: (payload: TopicSubscriptionAck) => void;
  /** Current opaque event-feed cursor issued to this connection. */
  feed_cursor: (payload: IssuedFeedCursor) => void;
  /** Emitted after cursor-based replay finishes on reconnection/resume. */
  feed_replay_complete: (payload: {
    replayedCount: number;
    nextCursor: string | null;
    hasMore: boolean;
  }) => void;
  /** Error emitted when cursor validation or feed resume fails. */
  feed_error: (payload: { code: string; message: string }) => void;
  /** A chat message broadcast to a delivery room. */
  message: (payload: ChatMessageBroadcast) => void;
  /** A participant started/stopped typing in a delivery room. */
  typing: (payload: TypingBroadcast) => void;
  /** A participant read messages in a delivery room. */
  read_receipt: (payload: ReadReceiptBroadcast) => void;
  /** Room join/chat errors (e.g. not a participant of the delivery). */
  chat_error: (payload: ChatErrorPayload) => void;
}

/** Client → server chat message, sent to a joined `delivery:<id>` room. */
export interface ChatMessagePayload {
  deliveryId: string;
  content: string;
}

export interface ChatMessageBroadcast {
  id: string;
  deliveryId: string;
  content: string;
  sender: { userId: string; role?: string };
  createdAt: string;
}

export interface TypingPayload {
  deliveryId: string;
  isTyping: boolean;
}

export interface TypingBroadcast extends TypingPayload {
  userId: string;
}

export interface ReadReceiptPayload {
  deliveryId: string;
  messageIds: string[];
}

export interface ReadReceiptBroadcast extends ReadReceiptPayload {
  userId: string;
  readAt: string;
}

export interface ChatErrorPayload {
  event: string;
  message: string;
  deliveryId?: string;
}

/**
 * Events that clients emit to the server.
 */
export interface ClientToServerEvents {
  pong: (payload: PongPayload) => void;
  join_room: (room: string) => void;
  leave_room: (room: string) => void;
  /** Fired by a client to acknowledge a queued server-side message. */
  message_ack: (messageId: string) => void;
  /** Fired by driver upon reconnection to flush offline-buffered updates. */
  location_sync: (payload: LocationSyncPayload) => void;
  /** Fired by driver to broadcast a live GPS fix to a delivery room. */
  driver_location_update: (payload: DriverLocationUpdatePayload) => void;
  /** Fired by client to submit a refreshed JWT without reconnecting. */
  auth_refresh: (payload: AuthRefreshPayload) => void;
  /** Legacy token-refresh event used by older clients. */
  refresh_token: (payload: RefreshTokenPayload) => void;
  /** Send a chat message to a joined delivery room. */
  message: (payload: ChatMessagePayload) => void;
  /** Typing indicator for a joined delivery room. */
  typing: (payload: TypingPayload) => void;
  /** Read receipt for messages in a joined delivery room. */
  read_receipt: (payload: ReadReceiptPayload) => void;
  /** Subscribe to specific on-chain event topics (eventType + optional contractId). */
  subscribe: (payload: TopicSubscribePayload, ack?: (res: TopicSubscriptionAck) => void) => void;
  /** Unsubscribe from specific on-chain event topics. */
  unsubscribe: (payload: TopicSubscribePayload, ack?: (res: TopicSubscriptionAck) => void) => void;
  /** Resume event feed from an opaque cursor with bounded pagination. */
  'feed:resume': (
    payload: { cursor: string; limit?: number },
    ack?: (res: ReplayFromCursorResult) => void,
  ) => void;
}

/**
 * Inter-server events (for multi-node setups).
 */
export interface InterServerEvents {
  ping: () => void;
}

/**
 * Per-socket data typed on the Socket instance.
 */
export interface SocketData {
  userId?: string;
  token?: string;
  connectedAt: number;
  /** JWT expiration timestamp in ms */
  tokenExp?: number;
}

/**
 * Typed Socket alias used across the sockets layer.
 */
export type TypedSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/**
 * Result of a health-check sweep.
 */
export interface HealthCheckResult {
  checkedAt: string;
  totalConnections: number;
  staleConnectionsEvicted: number;
  activeConnections: number;
}
