import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import prometheusMetricsService from '../services/prometheusMetricsService';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

const ALLOWED_INTERVALS = new Set(['1h', '24h', '7d', '30d']);

/**
 * Exposes operational metrics in Prometheus text exposition format.
 * Authentication and feature gating are enforced by metricsRoutes.
 */
export const getPrometheusMetrics = async (
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const output = await prometheusMetricsService.render();
    res
      .status(StatusCodes.OK)
      .setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(output);
  } catch (error) {
    next(error);
  }
};

/**
 * Admin-only endpoint summarizing handoff proof-verification rates,
 * failure reasons, and expiry patterns over the requested interval.
 */
export const getAdminProofMetrics = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const interval = typeof req.query.interval === 'string' ? req.query.interval.trim() : '24h';
    if (!ALLOWED_INTERVALS.has(interval)) {
      throw new AppError(
        'Invalid interval. Allowed values: 1h, 24h, 7d, 30d',
        StatusCodes.BAD_REQUEST,
      );
    }

    const summary = await prometheusMetricsService.getProofVerificationSummary(interval);
    sendSuccess(res, summary, 'Proof verification metrics retrieved successfully', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};
