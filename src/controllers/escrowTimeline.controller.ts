import type { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status-codes';
import {
  escrowTimelineService,
  type EscrowTimelineService,
  type GetEscrowTimelineOptions,
} from '../services/escrowTimelineService';
import { AppError } from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';
import type { EscrowTimelineQuery } from '../validators/escrowTimelineValidator';

/**
 * HTTP boundary for the escrow activity timeline (#350).
 *
 * Reads the validated request, delegates to the service, and maps "no such
 * escrow" onto a 404. It holds no business logic and never touches a model.
 */
export class EscrowTimelineController {
  constructor(private readonly service: EscrowTimelineService = escrowTimelineService) {}

  /** `GET /api/v1/escrow/:escrowId/timeline` */
  async getByEscrowId(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { escrowId } = req.params;
      const timeline = await this.service.getTimeline(escrowId, toOptions(req));

      if (!timeline) {
        throw new AppError(`No escrow found for id ${escrowId}`, httpStatus.NOT_FOUND);
      }

      sendSuccess(res, timeline, 'Escrow timeline retrieved successfully', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }

  /** `GET /api/v1/escrow/delivery/:deliveryId/timeline` */
  async getByDeliveryId(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { deliveryId } = req.params;
      const timeline = await this.service.getTimelineByDeliveryId(deliveryId, toOptions(req));

      if (!timeline) {
        throw new AppError(`No escrow found for delivery ${deliveryId}`, httpStatus.NOT_FOUND);
      }

      sendSuccess(res, timeline, 'Escrow timeline retrieved successfully', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }
}

/**
 * Read the paging options off a request already validated by
 * `escrowTimelineQuerySchema`, so the cast reflects a checked shape.
 */
function toOptions(req: Request): GetEscrowTimelineOptions {
  const query = req.query as unknown as EscrowTimelineQuery;
  return { limit: query.limit, cursor: query.cursor, order: query.order };
}

export const escrowTimelineController = new EscrowTimelineController();
