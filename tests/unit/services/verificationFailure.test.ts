import { classifyVerificationFailure } from '../../../src/services/verificationFailure';

describe('verification failure taxonomy', () => {
  it('classifies timeout as retryable', () => {
    expect(classifyVerificationFailure(new Error('RPC deadline exceeded'))).toMatchObject({ category: 'timeout', retryable: true });
  });
  it('classifies contract mismatch as terminal', () => {
    expect(classifyVerificationFailure(new Error('contract ABI version mismatch'))).toMatchObject({ category: 'contract-mismatch', retryable: false });
  });
  it('classifies missing escrow as terminal not-found', () => {
    expect(classifyVerificationFailure(new Error('Escrow not found'))).toMatchObject({ category: 'not-found', retryable: false });
  });
});
