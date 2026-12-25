import logger from '../config/logger';

// XDR is base64 ASCII, so slicing it by character also bounds UTF-8 bytes.
// Keep normal records reference-only. A preview is never used to replay or hash.
export function guardPayload(
  value: string,
  limit: number,
  transactionHash: string,
  topic: string,
): { truncated?: true; preview?: string } {
  if (value.length <= limit) return {};
  logger.warn('[EventPoller] Payload truncated', {
    transactionHash,
    topic,
    bytes: value.length,
    limit,
  });
  const overhead = JSON.stringify({ truncated: true, preview: '' }).length;
  return { truncated: true, preview: value.slice(0, Math.max(0, limit - overhead)) };
}
