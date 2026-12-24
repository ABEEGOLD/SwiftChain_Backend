/**
 * driverHandoffService.ts
 *
 * Driver handoff confirmation (issue #379): at handoff the assigned driver
 * confirms where and when the parcel changed hands. The validated
 * location + timestamp are stored on the delivery and mirrored onto its
 * proof-of-delivery record, and are bound into the completion payload that
 * is HMAC-signed for proof of delivery, so the attestation hash covers the
 * confirmation and cannot be re-pointed at a different place or time
 * without invalidating the signature.
 *
 * On-chain seam: `attestationHash` (sha256 of the canonical completion
 * payload) is the value a future on-chain completion submission would
 * anchor. Nothing here submits anything on-chain, so the exposed
 * `onChain.status` is always 'not_submitted' — never a faked success.
 */

import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import Delivery, {
  DeliveryStatus,
  IDelivery,
  IDriverHandoffConfirmation,
} from '../models/Delivery';
import { UserRole } from '../interfaces/IUser';
import env from '../config/env';
import AppError from '../utils/AppError';
import logger from '../config/logger';

/** How far ahead of server time a client capture timestamp may be (clock skew). */
export const HANDOFF_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
/** Oldest capture timestamp accepted; older confirmations must be re-captured. */
export const HANDOFF_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface CaptureHandoffConfirmationInput {
  deliveryId: string;
  /** Authenticated user id of the confirming driver. */
  driverId: string;
  /** Authenticated role; capture is driver-only when a role is supplied. */
  role?: string;
  latitude?: unknown;
  longitude?: unknown;
  accuracyMeters?: unknown;
  /** Client capture time: ISO string, epoch ms, or Date. Required. */
  capturedAt?: unknown;
}

export interface HandoffRequester {
  id: string;
  role?: string;
}

export interface CompletionAttestation {
  /** The completion payload bound by the attestation hash and signature. */
  payload: Record<string, unknown>;
  canonicalPayload: string;
  /** sha256(canonicalPayload) — the value an on-chain submission would anchor. */
  attestationHash: string;
  signature: string;
  onChain: { status: 'not_submitted'; attestationHash: string };
}

export interface HandoffConfirmationView {
  handoffConfirmation: IDriverHandoffConfirmation | null;
  completionPayload: Record<string, unknown> | null;
  attestationHash: string | null;
  onChain: { status: 'not_submitted'; attestationHash: string | null };
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Validate a latitude/longitude pair. Missing coordinates are a distinct,
 * explicit failure: a handoff confirmation without a location is not a
 * confirmation at all, so it is rejected rather than stored as nulls.
 */
export function validateHandoffLocation(
  latitude: unknown,
  longitude: unknown,
): { latitude: number; longitude: number } {
  if (
    latitude === undefined ||
    latitude === null ||
    latitude === '' ||
    longitude === undefined ||
    longitude === null ||
    longitude === ''
  ) {
    throw new AppError(
      'Handoff location is required: both latitude and longitude must be provided.',
      StatusCodes.BAD_REQUEST,
    );
  }
  const lat = toFiniteNumber(latitude);
  const lng = toFiniteNumber(longitude);
  if (lat === null || lat < -90 || lat > 90) {
    throw new AppError('latitude must be a number between -90 and 90.', StatusCodes.BAD_REQUEST);
  }
  if (lng === null || lng < -180 || lng > 180) {
    throw new AppError('longitude must be a number between -180 and 180.', StatusCodes.BAD_REQUEST);
  }
  return { latitude: lat, longitude: lng };
}

function validateCapturedAt(value: unknown, now: Date): Date {
  if (value === undefined || value === null || value === '') {
    throw new AppError('Handoff timestamp (capturedAt) is required.', StatusCodes.BAD_REQUEST);
  }
  const capturedAt =
    value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  if (Number.isNaN(capturedAt.getTime())) {
    throw new AppError('capturedAt must be a valid timestamp.', StatusCodes.BAD_REQUEST);
  }
  if (capturedAt.getTime() - now.getTime() > HANDOFF_MAX_FUTURE_SKEW_MS) {
    throw new AppError('capturedAt must not be in the future.', StatusCodes.BAD_REQUEST);
  }
  if (now.getTime() - capturedAt.getTime() > HANDOFF_MAX_AGE_MS) {
    throw new AppError(
      'capturedAt is too old; re-capture the handoff confirmation.',
      StatusCodes.BAD_REQUEST,
    );
  }
  return capturedAt;
}

function validateAccuracy(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const accuracy = toFiniteNumber(value);
  if (accuracy === null || accuracy < 0) {
    throw new AppError(
      'accuracyMeters must be a non-negative number when provided.',
      StatusCodes.BAD_REQUEST,
    );
  }
  return accuracy;
}

/** Serialise a confirmation for inclusion in the signed completion payload. */
export function handoffConfirmationPayload(
  confirmation: IDriverHandoffConfirmation,
): Record<string, unknown> {
  return {
    driverId: confirmation.driverId,
    latitude: confirmation.latitude,
    longitude: confirmation.longitude,
    accuracyMeters: confirmation.accuracyMeters ?? null,
    capturedAt: new Date(confirmation.capturedAt).toISOString(),
    confirmedAt: new Date(confirmation.confirmedAt).toISOString(),
  };
}

export interface CompletionPayloadInput {
  deliveryId: string;
  driverId: string;
  photoHash: string | null;
  photoRef: string | null;
  latitude: number | null;
  longitude: number | null;
  timestamp: Date;
  handoffConfirmation?: IDriverHandoffConfirmation | null;
}

/**
 * Build the completion payload and its attestation. The confirmation (when
 * present) is embedded verbatim and also drives the top-level
 * latitude/longitude/timestamp, so the hash and HMAC signature bind the
 * confirmed place and time. Deterministic for a given input: re-deriving
 * it yields the same attestation hash.
 */
export function buildCompletionAttestation(input: CompletionPayloadInput): CompletionAttestation {
  const confirmation = input.handoffConfirmation ?? null;
  const payload: Record<string, unknown> = {
    schema: 'swiftchain.pod.v1',
    deliveryId: input.deliveryId,
    driverId: input.driverId,
    photoHash: input.photoHash,
    photoRef: input.photoRef,
    latitude: confirmation ? confirmation.latitude : input.latitude,
    longitude: confirmation ? confirmation.longitude : input.longitude,
    timestamp: (confirmation ? new Date(confirmation.capturedAt) : input.timestamp).toISOString(),
    handoffConfirmation: confirmation ? handoffConfirmationPayload(confirmation) : null,
  };
  const canonicalPayload = JSON.stringify(payload);
  const attestationHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');
  const signature = crypto
    .createHmac('sha256', env.POD_ATTESTATION_SECRET)
    .update(canonicalPayload)
    .digest('hex');
  return {
    payload,
    canonicalPayload,
    attestationHash,
    signature,
    onChain: { status: 'not_submitted', attestationHash },
  };
}

/** Participants may read a delivery's handoff/proof data; admins may too. */
export function isDeliveryParticipant(delivery: IDelivery, requester: HandoffRequester): boolean {
  if (requester.role === UserRole.ADMIN) return true;
  const participants = [
    delivery.userId,
    delivery.driverId,
    delivery.sender ? String(delivery.sender) : undefined,
    delivery.recipient ? String(delivery.recipient) : undefined,
  ];
  return participants.some((id) => id !== undefined && id !== '' && id === requester.id);
}

export class DriverHandoffService {
  constructor(private readonly now: () => Date = (): Date => new Date()) {}

  private async loadDelivery(deliveryId: string): Promise<IDelivery> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }
    const delivery = await Delivery.findById(deliveryId);
    if (!delivery) {
      throw new AppError('Delivery not found.', StatusCodes.NOT_FOUND);
    }
    return delivery;
  }

  /**
   * Capture the assigned driver's handoff confirmation.
   *
   * @throws {AppError} 400 — missing/invalid location or timestamp.
   * @throws {AppError} 403 — not the assigned driver (capture is driver-only).
   * @throws {AppError} 404 — delivery not found.
   * @throws {AppError} 409 — delivery not in a handoff state, or already confirmed.
   */
  async captureHandoffConfirmation(
    input: CaptureHandoffConfirmationInput,
  ): Promise<{ delivery: IDelivery } & HandoffConfirmationView> {
    const location = validateHandoffLocation(input.latitude, input.longitude);
    const now = this.now();
    const capturedAt = validateCapturedAt(input.capturedAt, now);
    const accuracyMeters = validateAccuracy(input.accuracyMeters);

    if (input.role !== undefined && input.role !== UserRole.DRIVER) {
      throw new AppError(
        'Only the assigned driver may confirm the handoff.',
        StatusCodes.FORBIDDEN,
      );
    }

    const delivery = await this.loadDelivery(input.deliveryId);

    if (!delivery.driverId || delivery.driverId !== input.driverId) {
      throw new AppError(
        'Only the driver assigned to this delivery may confirm the handoff.',
        StatusCodes.FORBIDDEN,
      );
    }

    if (
      delivery.status !== DeliveryStatus.ASSIGNED &&
      delivery.status !== DeliveryStatus.IN_PROGRESS
    ) {
      throw new AppError(
        `Cannot confirm handoff for a delivery with status '${delivery.status}'.`,
        StatusCodes.CONFLICT,
      );
    }

    if (delivery.handoffConfirmation) {
      // The confirmation is bound into the attestation; replacing it would
      // silently re-point an already-issued hash at a new place/time.
      throw new AppError(
        'Handoff has already been confirmed for this delivery.',
        StatusCodes.CONFLICT,
      );
    }

    const confirmation: IDriverHandoffConfirmation = {
      driverId: input.driverId,
      latitude: location.latitude,
      longitude: location.longitude,
      ...(accuracyMeters !== undefined ? { accuracyMeters } : {}),
      capturedAt,
      confirmedAt: now,
    };
    delivery.handoffConfirmation = confirmation;

    // Mirror onto the proof record and re-bind its signed payload. If no
    // proof photo exists yet, proof upload picks the confirmation up from
    // the delivery and binds it then (see proofOfDeliveryService).
    if (delivery.proofOfDelivery) {
      const attestation = buildCompletionAttestation({
        deliveryId: String(delivery._id),
        driverId: delivery.proofOfDelivery.uploadedBy,
        photoHash: delivery.proofOfDelivery.contentHash,
        photoRef: delivery.proofOfDelivery.storageKey,
        latitude: location.latitude,
        longitude: location.longitude,
        timestamp: capturedAt,
        handoffConfirmation: confirmation,
      });
      delivery.proofOfDelivery = {
        ...delivery.proofOfDelivery,
        handoffConfirmation: confirmation,
        signedPayload: {
          payload: attestation.payload,
          canonicalPayload: attestation.canonicalPayload,
          signature: attestation.signature,
          attestationHash: attestation.attestationHash,
          signedAt: now,
        },
      };
      delivery.markModified('proofOfDelivery');
    }

    await delivery.save();
    logger.info(
      `[DriverHandoffService] Handoff confirmed — delivery=${input.deliveryId} driver=${input.driverId}`,
    );
    return { delivery, ...this.view(delivery) };
  }

  /**
   * Read the handoff confirmation + completion attestation for a delivery.
   * Restricted to the delivery's participants (and admins).
   */
  async getHandoffConfirmation(
    deliveryId: string,
    requester: HandoffRequester,
  ): Promise<HandoffConfirmationView> {
    const delivery = await this.loadDelivery(deliveryId);
    if (!isDeliveryParticipant(delivery, requester)) {
      throw new AppError(
        "You are not allowed to view this delivery's handoff confirmation.",
        StatusCodes.FORBIDDEN,
      );
    }
    return this.view(delivery);
  }

  /** Project a delivery into the exposed confirmation/attestation view. */
  view(delivery: IDelivery): HandoffConfirmationView {
    const confirmation =
      delivery.handoffConfirmation ?? delivery.proofOfDelivery?.handoffConfirmation ?? null;
    const signed = delivery.proofOfDelivery?.signedPayload;
    if (!confirmation && !signed) {
      return {
        handoffConfirmation: null,
        completionPayload: null,
        attestationHash: null,
        onChain: { status: 'not_submitted', attestationHash: null },
      };
    }
    if (signed) {
      const attestationHash =
        signed.attestationHash ??
        crypto.createHash('sha256').update(signed.canonicalPayload).digest('hex');
      return {
        handoffConfirmation: confirmation,
        completionPayload: signed.payload,
        attestationHash,
        onChain: { status: 'not_submitted', attestationHash },
      };
    }
    // Confirmation captured before any proof photo: the completion payload
    // can already be derived (photo fields null) so participants and a
    // future on-chain submission see the bound place/time.
    const attestation = buildCompletionAttestation({
      deliveryId: String(delivery._id),
      driverId: (confirmation as IDriverHandoffConfirmation).driverId,
      photoHash: null,
      photoRef: null,
      latitude: (confirmation as IDriverHandoffConfirmation).latitude,
      longitude: (confirmation as IDriverHandoffConfirmation).longitude,
      timestamp: new Date((confirmation as IDriverHandoffConfirmation).capturedAt),
      handoffConfirmation: confirmation,
    });
    return {
      handoffConfirmation: confirmation,
      completionPayload: attestation.payload,
      attestationHash: attestation.attestationHash,
      onChain: attestation.onChain,
    };
  }
}

export const driverHandoffService = new DriverHandoffService();
export default driverHandoffService;
