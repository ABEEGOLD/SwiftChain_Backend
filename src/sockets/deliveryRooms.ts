import { Types } from 'mongoose';
import { Server as SocketIOServer } from 'socket.io';
import Delivery from '../models/Delivery';
import User from '../models/User';
import Fleet from '../models/Fleet';
import { UserRole } from '../interfaces/IUser';
import logger from '../config/logger';
import { deliveryRoom, DELIVERY_ROOM_PREFIX } from './location.service';
import {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from './socket.types';
import {
  ContractEventFrame,
  ContractEventUpdatedFrame,
  ContractSocketEventName,
  validateContractSocketFrame,
} from './eventContracts';
import { topicSubscriptionManager } from './topicSubscriptions';
import { backpressureManager } from './backpressure';

export { deliveryRoom, DELIVERY_ROOM_PREFIX };

/**
 * Global admin-only Socket.IO room for on-chain contract event monitoring.
 */
export const ADMIN_EVENTS_ROOM = 'admin:events';

export type TypedSocketServer = SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/**
 * Extract the delivery ID from a `delivery:<id>` room name, or `null` for any
 * other room.
 */
export function parseDeliveryRoom(room: string): string | null {
  return room.startsWith(DELIVERY_ROOM_PREFIX) ? room.slice(DELIVERY_ROOM_PREFIX.length) : null;
}

/**
 * Return whether `userId` is allowed to join `admin:events` (staff/admin only).
 */
export async function canJoinAdminRoom(userId: string | undefined): Promise<boolean> {
  if (!userId || !Types.ObjectId.isValid(userId)) {
    return false;
  }

  const user = await User.findById(userId).select('role').lean();
  return user?.role === UserRole.ADMIN;
}

/**
 * Return whether `userId` is authorized to join `delivery:<deliveryId>`:
 *   - Staff (`UserRole.ADMIN`)
 *   - Delivery participant (`sender`, `recipient`, `userId`)
 *   - Assigned driver (`driverId`)
 *   - Fleet member (`ownerId`, `members.userId`, or `drivers` of a fleet that
 *     owns/manages the delivery's assigned driver or referenced `fleetId`)
 */
export async function canJoinDeliveryRoom(
  userId: string | undefined,
  deliveryId: string,
): Promise<boolean> {
  if (!userId || !Types.ObjectId.isValid(userId) || !Types.ObjectId.isValid(deliveryId)) {
    return false;
  }

  const [delivery, user] = await Promise.all([
    Delivery.findById(deliveryId).select('sender recipient driverId userId metadata').lean(),
    User.findById(userId).select('role').lean(),
  ]);

  if (!delivery || !user) {
    return false;
  }

  if (user.role === UserRole.ADMIN) {
    return true;
  }

  const directParticipants = [
    delivery.sender,
    delivery.recipient,
    delivery.driverId,
    delivery.userId,
  ]
    .filter((id) => id !== undefined && id !== null)
    .map(String);

  if (directParticipants.includes(userId)) {
    return true;
  }

  // Check fleet membership: either the delivery's metadata.fleetId or the
  // delivery's assigned driver belongs to a fleet where `userId` is a member/owner.
  const userOid = new Types.ObjectId(userId);
  const fleetMembershipFilter = {
    $or: [{ ownerId: userOid }, { 'members.userId': userOid }, { drivers: userOid }],
  };

  const metadataFleetId =
    delivery.metadata && typeof delivery.metadata.fleetId === 'string'
      ? delivery.metadata.fleetId
      : undefined;

  if (metadataFleetId && Types.ObjectId.isValid(metadataFleetId)) {
    const inDeliveryFleet = await Fleet.exists({
      _id: new Types.ObjectId(metadataFleetId),
      ...fleetMembershipFilter,
    });
    if (inDeliveryFleet) {
      return true;
    }
  }

  if (delivery.driverId && Types.ObjectId.isValid(String(delivery.driverId))) {
    const driverOid = new Types.ObjectId(String(delivery.driverId));
    const sharesFleetWithDriver = await Fleet.exists({
      $and: [
        { $or: [{ ownerId: driverOid }, { 'members.userId': driverOid }, { drivers: driverOid }] },
        fleetMembershipFilter,
      ],
    });
    if (sharesFleetWithDriver) {
      return true;
    }
  }

  return false;
}

/**
 * Fan out a validated frame to target rooms, applying per-connection topic
 * filters (#402) and per-connection backpressure (#403) before emission.
 */
function fanOutFrameToRooms(
  io: TypedSocketServer,
  eventName: ContractSocketEventName,
  frame: ContractEventFrame | ContractEventUpdatedFrame,
): void {
  const targetRooms = frame.deliveryId
    ? [deliveryRoom(frame.deliveryId), ADMIN_EVENTS_ROOM]
    : [ADMIN_EVENTS_ROOM];

  const adapterRooms = io.sockets?.adapter?.rooms;
  const connectedSockets = io.sockets?.sockets;

  if (!adapterRooms || !connectedSockets) {
    let chain = io.to(targetRooms[0]);
    for (let i = 1; i < targetRooms.length; i += 1) {
      chain = chain.to(targetRooms[i]);
    }
    chain.emit(eventName, frame as never);
    return;
  }

  const recipientSocketIds = new Set<string>();
  for (const room of targetRooms) {
    const members = adapterRooms.get(room);
    if (!members) continue;
    for (const socketId of members) {
      recipientSocketIds.add(socketId);
    }
  }

  for (const socketId of recipientSocketIds) {
    if (!topicSubscriptionManager.matchesTopicFilter(socketId, frame)) {
      continue;
    }

    const targetSocket = connectedSockets.get(socketId);
    if (!targetSocket) {
      continue;
    }

    backpressureManager.dispatch(socketId, eventName, frame, (ev, payload) => {
      targetSocket.emit(ev as ContractSocketEventName, payload as never);
    });
  }
}

/**
 * Emit a validated `contract_event` frame to the appropriate delivery room
 * (`delivery:<id>`) and the global admin channel (`admin:events`).
 *
 * Returns `true` when the frame passed contract validation and was emitted.
 */
export function emitContractEventToRooms(
  io: TypedSocketServer,
  frame: ContractEventFrame,
): boolean {
  const validation = validateContractSocketFrame(ContractSocketEventName.CONTRACT_EVENT, frame);
  if (!validation.success) {
    return false;
  }

  const validFrame = validation.data;
  fanOutFrameToRooms(io, ContractSocketEventName.CONTRACT_EVENT, validFrame);

  logger.debug('[DeliveryRooms] Emitted contract_event', {
    eventId: validFrame.eventId,
    eventName: validFrame.eventName,
    deliveryId: validFrame.deliveryId,
    ledger: validFrame.proof.ledger,
    verdict: validFrame.confirmation.verdict,
  });

  return true;
}

/**
 * Emit a batch of `contract_event` frames in ascending ledger order so
 * subscribers in each room observe deterministic chain ordering.
 */
export function emitOrderedContractEventsToRooms(
  io: TypedSocketServer,
  frames: readonly ContractEventFrame[],
): number {
  const ordered = [...frames].sort((a, b) => a.proof.ledger - b.proof.ledger);
  let emitted = 0;
  for (const frame of ordered) {
    if (emitContractEventToRooms(io, frame)) {
      emitted += 1;
    }
  }
  return emitted;
}

/**
 * Emit a validated `contract_event_updated` frame to the delivery room and
 * the global admin channel when an event's confirmation count changes.
 */
export function emitContractEventUpdateToRooms(
  io: TypedSocketServer,
  frame: ContractEventUpdatedFrame,
): boolean {
  const validation = validateContractSocketFrame(
    ContractSocketEventName.CONTRACT_EVENT_UPDATED,
    frame,
  );
  if (!validation.success) {
    return false;
  }

  const validFrame = validation.data;
  fanOutFrameToRooms(io, ContractSocketEventName.CONTRACT_EVENT_UPDATED, validFrame);

  logger.debug('[DeliveryRooms] Emitted contract_event_updated', {
    eventId: validFrame.eventId,
    eventName: validFrame.eventName,
    deliveryId: validFrame.deliveryId,
    ledger: validFrame.proof.ledger,
    confirmations: validFrame.confirmation.confirmations,
    verdict: validFrame.confirmation.verdict,
  });

  return true;
}
