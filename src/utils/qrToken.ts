import {
  generateV1QrToken,
  getQrTokenSecret,
  getQrTokenTtlSeconds,
  hashQrToken,
  HandoffQrTokenV1,
  VerifiedQrToken,
  verifyQrToken as verifyVersionedQrToken,
} from '../services/qrTokenService';

export type HandoffQrToken = HandoffQrTokenV1;

export { getQrTokenTtlSeconds, getQrTokenSecret, hashQrToken };

export const generateQrToken = generateV1QrToken;

export function verifyQrToken(token: string): VerifiedQrToken {
  return verifyVersionedQrToken(token);
}
