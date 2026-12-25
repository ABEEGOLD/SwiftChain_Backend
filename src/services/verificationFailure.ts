import { StatusCodes } from 'http-status-codes';
import AppError from '../utils/AppError';

export type VerificationFailureCategory =
  | 'network'
  | 'stale-ledger'
  | 'contract-mismatch'
  | 'not-found'
  | 'timeout';

export interface VerificationFailurePolicy {
  category: VerificationFailureCategory;
  retryable: boolean;
  retryAfterMs: number | null;
  code: string;
}

const policies: Record<VerificationFailureCategory, VerificationFailurePolicy> = {
  network: { category: 'network', retryable: true, retryAfterMs: 1000, code: 'ESCROW_VERIFY_NETWORK' },
  'stale-ledger': { category: 'stale-ledger', retryable: true, retryAfterMs: 250, code: 'ESCROW_VERIFY_STALE_LEDGER' },
  'contract-mismatch': { category: 'contract-mismatch', retryable: false, retryAfterMs: null, code: 'ESCROW_VERIFY_CONTRACT_MISMATCH' },
  'not-found': { category: 'not-found', retryable: false, retryAfterMs: null, code: 'ESCROW_VERIFY_NOT_FOUND' },
  timeout: { category: 'timeout', retryable: true, retryAfterMs: 2000, code: 'ESCROW_VERIFY_TIMEOUT' },
};

export function classifyVerificationFailure(error: unknown): VerificationFailurePolicy {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (message.includes('timeout') || message.includes('deadline')) return policies.timeout;
  if (message.includes('not found') || message.includes('missing')) return policies['not-found'];
  if (message.includes('abi') || message.includes('contract') || message.includes('version')) return policies['contract-mismatch'];
  if (message.includes('stale') || message.includes('ledger')) return policies['stale-ledger'];
  return policies.network;
}

export function verificationFailureError(
  error: unknown,
  fallbackMessage = 'Escrow verification failed.',
): AppError {
  const policy = classifyVerificationFailure(error);
  return new AppError(
    `${fallbackMessage} Category: ${policy.category}.`,
    policy.category === 'not-found' ? StatusCodes.NOT_FOUND : policy.retryable ? StatusCodes.SERVICE_UNAVAILABLE : StatusCodes.CONFLICT,
    true,
    policy.code,
  );
}
