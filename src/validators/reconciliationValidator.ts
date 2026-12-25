import { z } from 'zod';
import { EscrowStatus } from '../models/Escrow';
import {
  RECONCILIATION_DRIFT_TYPES,
  RECONCILIATION_OUTCOMES,
  ReconciliationDriftType,
  ReconciliationOutcome,
} from '../models/ReconciliationRecord';

export const runReconciliationBodySchema = z.object({
  escrowId: z.string().trim().min(1).max(128).optional(),
  dryRun: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  statuses: z
    .array(z.enum(Object.values(EscrowStatus) as [EscrowStatus, ...EscrowStatus[]]))
    .optional(),
});

export type RunReconciliationBody = z.infer<typeof runReconciliationBodySchema>;

export const listReconciliationRecordsQuerySchema = z.object({
  outcome: z
    .enum(RECONCILIATION_OUTCOMES as unknown as [ReconciliationOutcome, ...ReconciliationOutcome[]])
    .optional(),
  driftType: z
    .enum(
      RECONCILIATION_DRIFT_TYPES as unknown as [
        ReconciliationDriftType,
        ...ReconciliationDriftType[],
      ],
    )
    .optional(),
  escrowId: z.string().trim().min(1).max(128).optional(),
  deliveryId: z.string().trim().min(1).max(128).optional(),
  contractId: z.string().trim().min(1).max(128).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export type ListReconciliationRecordsQuery = z.infer<typeof listReconciliationRecordsQuerySchema>;

export const reconciliationRecordParamsSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, 'id must be a valid MongoDB ObjectId'),
});

export type ReconciliationRecordParams = z.infer<typeof reconciliationRecordParamsSchema>;
