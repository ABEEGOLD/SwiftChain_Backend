import { Server as SocketIOServer } from 'socket.io';
import { Server as HttpServer } from 'http';
import env from '../config/env';
import logger from '../config/logger';
import { socketService } from './socket.service';
import { registerSyncHandler } from './syncHandler';
import { registerLocationHandler } from './locationHandler';
import { messageQueueService } from './messageQueue';
import socketMetricsService from '../services/socketMetricsService';
import {
  PongPayload,
  ServerToClientEvents,
  ClientToServerEvents,
  InterServerEvents,
  SocketData,
  TypedSocket,
  DeliveryStatusUpdatedPayload,
  EscrowLifecycleSocketPayload,
  HandoffEventPayload,
  ChatMessagePayload,
  TypingPayload,
  ReadReceiptPayload,
} from './socket.types';
import { chatMessageService, InvalidChatMessageError } from './chatMessage.service';
import {
  ADMIN_EVENTS_ROOM,
  canJoinAdminRoom,
  canJoinDeliveryRoom,
  deliveryRoom,
  emitContractEventToRooms,
  emitContractEventUpdateToRooms,
  emitOrderedContractEventsToRooms,
  parseDeliveryRoom,
} from './deliveryRooms';
import {
  ContractEventFrame,
  ContractEventUpdatedFrame,
  ContractSocketEventName,
} from './eventContracts';
import {
  topicSubscriptionManager,
  TopicSubscribePayload,
  TopicSubscriptionAck,
} from './topicSubscriptions';
import { backpressureManager } from './backpressure';
import { eventFeedService, ReplayFromCursorResult } from '../services/eventFeedService';
import jwt from 'jsonwebtoken';

const NOTIFICATION_ROOM_PREFIX = 'notifications:';

export const notificationRoom = (userId: string): string => `${NOTIFICATION_ROOM_PREFIX}${userId}`;

/**
 * The live server instance, captured by {@link initializeSocketServer} and
 * cleared by {@link shutdownSocketServer}. Module-level state is safe here:
 * a Node.js process runs one Socket.IO server (see the module doc above).
 */
let liveServer: TypedServer | null = null;

/**
 * Typed Socket.IO server alias used throughout the sockets layer.
 */
export type TypedServer = SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/**
 * Create and configure a typed Socket.IO server attached to the given
 * HTTP server.
 *
 * Responsibilities (controller layer):
 *   - Attach Socket.IO to the HTTP server with CORS config.
 *   - Register per-socket event handlers.
 *   - Delegate business logic to SocketService.
 *   - Start the health-check loop.
 *
 * @param httpServer - The Node.js HTTP server returned by `app.listen`.
 * @returns           The configured Socket.IO server instance.
 */
export function initializeSocketServer(httpServer: HttpServer): TypedServer {
  const io: TypedServer = new SocketIOServer(httpServer, {
    cors: {
      origin: env.CORS_ORIGIN,
      methods: ['GET', 'POST'],
      credentials: true,
    },
    // Use Socket.IO's built-in transport-level ping/pong as a fallback
    pingTimeout: env.SOCKET_PING_TIMEOUT_MS,
    pingInterval: env.SOCKET_PING_INTERVAL_MS,
    // Allow only websocket transport in production for efficiency
    transports: env.NODE_ENV === 'production' ? ['websocket'] : ['websocket', 'polling'],
  });

  // ─── Per-connection setup ──────────────────────────────────────────────────
  io.on('connection', (socket: TypedSocket) => {
    // Record connection in metrics
    socketMetricsService.recordConnection();

    // Extract authentication info from handshake
    const { userId, tokenExp } = extractAuthInfo(socket);

    // Store auth data on socket data
    socket.data.connectedAt = Date.now();
    if (userId) socket.data.userId = userId;
    if (tokenExp) (socket.data as any).tokenExp = tokenExp;
    if (userId) {
      const room = notificationRoom(userId);
      socket.join(room);
      socketService.trackRoomJoin(socket.id, room);
    }

    // Register the connection in the service layer with token expiration
    socketService.registerConnection(socket, userId, tokenExp);

    // Register per-connection backpressure policy (#403)
    backpressureManager.registerConnection(socket.id, (reason) => {
      socket.emit('disconnect_notice', {
        socketId: socket.id,
        userId: socket.data.userId,
        reason,
        connectedDurationMs: Date.now() - socket.data.connectedAt,
      });
      socket.disconnect(true);
    });

    // Issue initial opaque feed cursor and replay missed events if reconnecting with cursor (#404)
    const initialCursor = eventFeedService.issueCursor({ connectionId: socket.id });
    socket.emit('feed_cursor', initialCursor);

    const handshakeCursor = extractFeedCursor(socket);
    if (handshakeCursor) {
      void replayCursorForSocket(socket, handshakeCursor);
    }

    // ── offline sync handler ─────────────────────────────────────────────────
    registerSyncHandler(socket);

    // ── real-time location broadcast handler ─────────────────────────────────
    registerLocationHandler(io, socket);

    // ── token refresh handler ─────────────────────────────────────────────────────
    socket.on('refresh_token', (payload: { token: string }) => {
      const token = payload?.token;
      if (!token) {
        logger.warn(`[Socket] refresh_token missing token – socketId=${socket.id}`);
        socket.emit('auth_expired');
        socket.disconnect(true);
        return;
      }
      try {
        const rawToken = token.startsWith('Bearer ') ? token.slice(7) : token;
        const decoded = jwt.verify(rawToken, env.JWT_SECRET) as { userId?: string; exp?: number };
        const newExp = typeof decoded.exp === 'number' ? decoded.exp * 1000 : undefined;
        if (newExp) {
          (socket.data as any).tokenExp = newExp;
          socketService.updateTokenExpiration(socket.id, newExp);
          logger.info(`[Socket] Token refreshed for socketId=${socket.id}`);
        }
      } catch (err) {
        logger.warn(
          `Token refresh verification failed for socket ${socket.id}: ${(err as Error).message}`,
        );
        socket.emit('auth_expired');
        socket.disconnect(true);
      }
    });

    // ── pong handler ────────────────────────────────────────────────────────
    socket.on('pong', (payload: PongPayload) => {
      socketService.handlePong(socket, payload);
      if (typeof payload?.latency === 'number') {
        backpressureManager.recordLatency(socket.id, payload.latency, (buffered) => {
          socket.emit(buffered.eventName as ContractSocketEventName, buffered.payload as never);
        });
      }
    });

    // ── topic-based subscribe/unsubscribe (#402) ─────────────────────────────
    socket.on(
      'subscribe',
      (payload: TopicSubscribePayload, ack?: (res: TopicSubscriptionAck) => void) => {
        const result = topicSubscriptionManager.subscribe(socket.id, payload);
        socket.emit('subscribe_ack', result);
        if (typeof ack === 'function') {
          ack(result);
        }
      },
    );

    socket.on(
      'unsubscribe',
      (payload: TopicSubscribePayload, ack?: (res: TopicSubscriptionAck) => void) => {
        const result = topicSubscriptionManager.unsubscribe(socket.id, payload);
        socket.emit('unsubscribe_ack', result);
        if (typeof ack === 'function') {
          ack(result);
        }
      },
    );

    // ── cursor-based event feed resume (#404) ────────────────────────────────
    socket.on(
      'feed:resume',
      async (
        payload: { cursor: string; limit?: number },
        ack?: (res: ReplayFromCursorResult) => void,
      ) => {
        const result = await replayCursorForSocket(socket, payload?.cursor, payload?.limit);
        if (typeof ack === 'function') {
          ack(result);
        }
      },
    );

    // ── room join tracking ───────────────────────────────────────────────────
    socket.on('join_room', async (room: string) => {
      if (typeof room !== 'string' || room.trim() === '') return;
      if (room.startsWith(NOTIFICATION_ROOM_PREFIX)) {
        socket.emit('chat_error', {
          event: 'join_room',
          message: 'Notification rooms are joined automatically for the authenticated user',
        });
        return;
      }

      if (room === ADMIN_EVENTS_ROOM) {
        try {
          const allowed = await canJoinAdminRoom(socket.data.userId);
          if (!allowed) {
            logger.warn(`[Socket] id=${socket.id} denied join for admin room="${room}"`);
            socket.emit('chat_error', {
              event: 'join_room',
              message: 'Admin privileges required for this room',
            });
            return;
          }
        } catch (err) {
          logger.error(`[Socket] join_room check failed room="${room}": ${(err as Error).message}`);
          socket.emit('chat_error', {
            event: 'join_room',
            message: 'Unable to join room',
          });
          return;
        }
      }

      const deliveryId = parseDeliveryRoom(room);
      if (deliveryId !== null) {
        try {
          const allowed = await canJoinDeliveryRoom(socket.data.userId, deliveryId);
          if (!allowed) {
            logger.warn(`[Socket] id=${socket.id} denied join for room="${room}"`);
            socket.emit('chat_error', {
              event: 'join_room',
              message: 'Not a participant of this delivery',
              deliveryId,
            });
            return;
          }
        } catch (err) {
          logger.error(`[Socket] join_room check failed room="${room}": ${(err as Error).message}`);
          socket.emit('chat_error', {
            event: 'join_room',
            message: 'Unable to join room',
            deliveryId,
          });
          return;
        }
      }

      socket.join(room);
      socketService.trackRoomJoin(socket.id, room);
      logger.info(`[Socket] id=${socket.id} joined room="${room}"`);
    });

    // ── delivery-scoped chat ─────────────────────────────────────────────────
    socket.on('message', async (payload: ChatMessagePayload) => {
      const deliveryId = payload?.deliveryId;
      const userId = socket.data.userId;
      if (
        !userId ||
        typeof deliveryId !== 'string' ||
        !socket.rooms.has(deliveryRoom(deliveryId))
      ) {
        socket.emit('chat_error', {
          event: 'message',
          message: 'Join the delivery room before sending messages',
          deliveryId,
        });
        return;
      }

      try {
        const saved = await chatMessageService.createDeliveryMessage(deliveryId, userId, payload);
        io.to(deliveryRoom(deliveryId)).emit('message', {
          id: String(saved._id),
          deliveryId,
          content: saved.content,
          sender: { userId, role: saved.senderRole },
          createdAt: new Date(saved.createdAt).toISOString(),
        });
      } catch (err) {
        const message =
          err instanceof InvalidChatMessageError ? err.message : 'Failed to send message';
        if (!(err instanceof InvalidChatMessageError)) {
          logger.error(`[Socket] message persist failed: ${(err as Error).message}`);
        }
        socket.emit('chat_error', { event: 'message', message, deliveryId });
      }
    });

    socket.on('typing', (payload: TypingPayload) => {
      const deliveryId = payload?.deliveryId;
      const userId = socket.data.userId;
      if (
        !userId ||
        typeof deliveryId !== 'string' ||
        !socket.rooms.has(deliveryRoom(deliveryId))
      ) {
        return;
      }
      socket.to(deliveryRoom(deliveryId)).emit('typing', {
        deliveryId,
        userId,
        isTyping: Boolean(payload.isTyping),
      });
    });

    socket.on('read_receipt', async (payload: ReadReceiptPayload) => {
      const deliveryId = payload?.deliveryId;
      const userId = socket.data.userId;
      if (
        !userId ||
        typeof deliveryId !== 'string' ||
        !socket.rooms.has(deliveryRoom(deliveryId))
      ) {
        return;
      }
      try {
        const messageIds = await chatMessageService.markRead(
          deliveryId,
          payload.messageIds,
          userId,
        );
        if (messageIds.length === 0) return;
        socket.to(deliveryRoom(deliveryId)).emit('read_receipt', {
          deliveryId,
          userId,
          messageIds,
          readAt: new Date().toISOString(),
        });
      } catch (err) {
        const message =
          err instanceof InvalidChatMessageError ? err.message : 'Failed to record read receipt';
        socket.emit('chat_error', { event: 'read_receipt', message, deliveryId });
      }
    });

    socket.on('message_ack', (messageId: string) => {
      const userId = socket.data.userId;
      if (!userId) {
        logger.warn(`[Socket] Acknowledgement received without userId for socket=${socket.id}`);
        return;
      }

      const removed = messageQueueService.acknowledge(userId, messageId);
      logger.debug(
        removed
          ? `[Socket] Acked queued message messageId=${messageId} userId=${userId}`
          : `[Socket] Ack ignored; messageId=${messageId} not found for userId=${userId}`,
      );
    });

    // ── room leave tracking ──────────────────────────────────────────────────
    socket.on('leave_room', (room: string) => {
      if (room.startsWith(NOTIFICATION_ROOM_PREFIX)) return;
      socket.leave(room);
      socketService.trackRoomLeave(socket.id, room);
      logger.info(`[Socket] id=${socket.id} left room="${room}"`);
    });

    // ── disconnect handler ───────────────────────────────────────────────────
    socket.on('disconnect', (reason: string) => {
      // Record disconnection in metrics
      socketMetricsService.recordDisconnection();

      topicSubscriptionManager.clearSocket(socket.id);
      backpressureManager.unregisterConnection(socket.id);
      socketService.handleDisconnect(socket, reason);
    });

    // ── error handler ────────────────────────────────────────────────────────
    socket.on('error', (err: Error) => {
      logger.error(`[Socket] Error on id=${socket.id}: ${err.message}`, { stack: err.stack });
    });
  });

  // ─── Application-level health checks ──────────────────────────────────────
  socketService.startHealthChecks(io);

  // Capture the live instance so server-side emitters (indexer, jobs) can
  // broadcast without holding a reference to the HTTP server.
  liveServer = io;

  eventFeedService.setEmitter({
    emitContractEvent: (frame) => {
      emitContractEventToRooms(io, frame);
    },
    emitContractEventUpdated: (frame) => {
      emitContractEventUpdateToRooms(io, frame);
    },
  });

  logger.info('[Socket] Socket.IO server initialised and health-check loop started');

  return io;
}

/**
 * Single live Socket.IO entry point: this module is the ONLY server the
 * process starts (`src/server.ts` → `initializeSocketServer`), so all
 * realtime emits route through here — including server-side pushes from
 * background services such as the escrow indexer below.
 *
 * Broadcast a chain-confirmed delivery status change to the delivery's room
 * (`delivery:<id>`, joined via `join_room`). Safe to call before the server
 * is initialised or after shutdown: it logs and returns instead of throwing,
 * so a socket outage can never fail the indexer's DB write (issue #212).
 *
 * @param deliveryId - Delivery the status change applies to; names the room.
 * @param payload    - Contract id, delivery id and new status to broadcast.
 */
export function emitDeliveryStatusUpdated(
  deliveryId: string,
  payload: DeliveryStatusUpdatedPayload,
): void {
  if (!liveServer) {
    logger.warn(
      `[Socket] delivery_status_updated dropped for delivery=${deliveryId} — Socket.IO server not initialised`,
    );
    return;
  }
  liveServer.to(`delivery:${deliveryId}`).emit('delivery_status_updated', payload);
}

/** Broadcast a confirmed escrow transition only to its delivery and participants. */
export function emitEscrowLifecycle(
  deliveryId: string,
  participantIds: readonly string[],
  payload: EscrowLifecycleSocketPayload,
): void {
  if (!liveServer) {
    logger.warn(
      `[Socket] ${
        payload.status === 'locked' ? 'escrow_locked' : 'escrow_released'
      } dropped for delivery=${deliveryId} — Socket.IO server not initialised`,
    );
    return;
  }

  const event = payload.status === 'locked' ? 'escrow_locked' : 'escrow_released';
  liveServer.to(deliveryRoom(deliveryId)).emit(event, payload);
  const rooms = new Set(participantIds.filter((userId) => userId.length > 0).map(notificationRoom));
  for (const room of rooms) {
    liveServer.to(room).emit(event, payload);
  }
}

/** Broadcast a successful or failed handoff verification to the delivery room. */
export function emitHandoffEvent(deliveryId: string, payload: HandoffEventPayload): void {
  if (!liveServer) {
    logger.warn(
      `[Socket] handoff_event dropped for delivery=${deliveryId} — Socket.IO server not initialised`,
    );
    return;
  }
  liveServer.to(`delivery:${deliveryId}`).emit('handoff_event', payload);
}

/**
 * Broadcast a validated, typed on-chain `contract_event` frame to the
 * scoped delivery room and global admin channel.
 */
export function emitContractEvent(frame: ContractEventFrame): boolean {
  if (!liveServer) {
    logger.warn(
      `[Socket] contract_event dropped for eventId=${frame.eventId} — Socket.IO server not initialised`,
    );
    return false;
  }
  return emitContractEventToRooms(liveServer, frame);
}

/**
 * Broadcast a batch of `contract_event` frames in ascending ledger order.
 */
export function emitOrderedContractEvents(frames: readonly ContractEventFrame[]): number {
  if (!liveServer) {
    logger.warn('[Socket] contract_event batch dropped — Socket.IO server not initialised');
    return 0;
  }
  return emitOrderedContractEventsToRooms(liveServer, frames);
}

/**
 * Broadcast a confirmation-count update (`contract_event_updated`) for a
 * previously emitted contract event.
 */
export function emitContractEventUpdated(frame: ContractEventUpdatedFrame): boolean {
  if (!liveServer) {
    logger.warn(
      `[Socket] contract_event_updated dropped for eventId=${frame.eventId} — Socket.IO server not initialised`,
    );
    return false;
  }
  return emitContractEventUpdateToRooms(liveServer, frame);
}

/**
 * Gracefully shut down the Socket.IO server:
 *   - Stop the health-check loop.
 *   - Forcibly disconnect every connected client (drain).
 *   - Clear the in-memory connection registry.
 *   - Close the Socket.IO server itself.
 *
 * @param io - The Socket.IO server to shut down.
 */
export async function shutdownSocketServer(io: TypedServer): Promise<void> {
  socketService.stopHealthChecks();

  // Drop the emit target first so a late in-flight emit logs instead of
  // writing to a closing server.
  liveServer = null;
  eventFeedService.setEmitter(null);
  const activeBefore = socketService.getConnectionCount();
  logger.info(`[Socket] Draining ${activeBefore} active connection(s)...`);

  // Force-close all client sockets so keep-alive / long-polling transports
  // do not hold the process open after HTTP has stopped accepting work.
  io.disconnectSockets(true);
  socketService.clearConnections();

  return new Promise((resolve, reject) => {
    io.close((err) => {
      if (err) {
        logger.error('[Socket] Error during shutdown:', err);
        return reject(err);
      }
      logger.info('[Socket] Socket.IO server shut down cleanly');
      resolve();
    });
  });
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Extract an authenticated user ID from the socket handshake.
 *
 * Clients should pass their JWT in the `auth` object:
 *   `socket = io(url, { auth: { userId: "..." } })`
 *
 * @param socket - The connecting socket.
 * @returns        The userId string, or undefined if absent.
 */
function extractAuthInfo(socket: TypedSocket): { userId?: string; tokenExp?: number } {
  const auth = socket.handshake.auth as Record<string, unknown>;
  const token = typeof auth?.token === 'string' ? auth.token : undefined;

  if (!token) {
    return {};
  }

  try {
    const rawToken = token.startsWith('Bearer ') ? token.slice(7) : token;
    const decoded = jwt.verify(rawToken, env.JWT_SECRET) as { userId?: string; exp?: number };
    return {
      userId: typeof decoded.userId === 'string' ? decoded.userId : undefined,
      tokenExp: typeof decoded.exp === 'number' ? decoded.exp * 1000 : undefined,
    };
  } catch (err) {
    logger.warn(`JWT verification failed for socket ${socket.id}: ${(err as Error).message}`);
    return {};
  }
}

/**
 * Extract a JWT token from the socket handshake.
 *
 * Clients should pass their token in the `auth` object:
 *   `socket = io(url, { auth: { token: 'Bearer <jwt>' } })`
 *
 * @param socket - The connecting socket.
 * @returns        The raw token string, or undefined if absent.
 */
function _extractToken(socket: TypedSocket): string | undefined {
  const auth = socket.handshake.auth as Record<string, unknown>;

  if (typeof auth?.token === 'string' && auth.token.trim()) {
    return auth.token.trim();
  }

  // Fallback: check query params
  const queryToken = socket.handshake.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }

  return undefined;
}

function extractFeedCursor(socket: TypedSocket): string | undefined {
  const auth = socket.handshake.auth as Record<string, unknown>;
  if (typeof auth?.cursor === 'string' && auth.cursor.trim()) {
    return auth.cursor.trim();
  }
  const queryCursor = socket.handshake.query?.cursor;
  if (typeof queryCursor === 'string' && queryCursor.trim()) {
    return queryCursor.trim();
  }
  return undefined;
}

async function replayCursorForSocket(
  socket: TypedSocket,
  cursor: string,
  limit?: number,
): Promise<ReplayFromCursorResult> {
  try {
    const result = await eventFeedService.replayFromCursor(cursor, {
      limit,
      connectionId: socket.id,
    });

    if (!result.success) {
      socket.emit('feed_error', {
        code: result.error?.code ?? 'INVALID_CURSOR',
        message: result.error?.message ?? 'Invalid feed cursor',
      });
      return result;
    }

    let replayedCount = 0;
    for (const frame of result.frames) {
      if (!topicSubscriptionManager.matchesTopicFilter(socket.id, frame)) {
        continue;
      }
      socket.emit(ContractSocketEventName.CONTRACT_EVENT, frame);
      replayedCount += 1;
    }

    if (result.nextCursor) {
      socket.emit('feed_cursor', {
        cursor: result.nextCursor,
        ledger: result.lastLedger,
        eventIndex: result.lastEventIndex,
      });
    }

    socket.emit('feed_replay_complete', {
      replayedCount,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
    });

    return result;
  } catch (err) {
    const message = (err as Error).message || 'Failed to replay events from cursor';
    logger.error(`[Socket] Cursor replay failed for socketId=${socket.id}: ${message}`);
    socket.emit('feed_error', { code: 'REPLAY_FAILED', message });
    return {
      success: false,
      frames: [],
      nextCursor: null,
      hasMore: false,
      lastLedger: 0,
      lastEventIndex: 0,
      error: { code: 'INVALID_CURSOR', message },
    };
  }
}
