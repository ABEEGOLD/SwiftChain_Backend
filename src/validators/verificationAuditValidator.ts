import { z } from 'zod';
import { VERIFICATION_AUDIT_ACTIONS } from '../services/auditService';

const outcomeSchema = z.enum([
  'verified',
  'unverified',
  'stale',
  'not_found',
  'forbidden',
  'error',
]);

/** Query validation for GET /api/v1/admin/verification-audit. */
export const verificationAuditQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  action: z.enum(VERIFICATION_AUDIT_ACTIONS).optional(),
  outcome: outcomeSchema.optional(),
  escrowId: z.string().trim().min(1).max(128).optional(),
  actorId: z.string().trim().min(1).max(128).optional(),
  public: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  ip: z.string().trim().min(1).max(64).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

export type VerificationAuditQuery = z.infer<typeof verificationAuditQuerySchema>;
export default verificationAuditQuerySchema;
