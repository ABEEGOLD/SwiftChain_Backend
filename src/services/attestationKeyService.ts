import crypto from 'crypto';
import AttestationSigningKey from '../models/AttestationSigningKey';
import AppError from '../utils/AppError';
import { StatusCodes } from 'http-status-codes';

export class AttestationKeyService {
  async rotate(secret: string): Promise<{ version: number; fingerprint: string; activatedAt: Date }> {
    if (secret.length < 32) throw new AppError('Attestation key must contain at least 32 characters.', StatusCodes.BAD_REQUEST);
    const current = await AttestationSigningKey.findOne({ role: 'active' }).sort({ version: -1 });
    if (current) {
      current.role = 'previous';
      current.deactivatedAt = new Date();
      await current.save();
    }
    const version = (current?.version ?? 0) + 1;
    const fingerprint = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
    const key = await AttestationSigningKey.create({ version, fingerprint, secret, role: 'active' });
    return { version: key.version, fingerprint: key.fingerprint, activatedAt: key.activatedAt };
  }

  async sign(payload: string): Promise<{ signature: string; keyFingerprint: string; keyVersion: number }> {
    const key = await AttestationSigningKey.findOne({ role: { $in: ['active', 'previous'] } }).select('+secret').sort({ version: -1 });
    if (!key) throw new AppError('No attestation signing key is configured.', StatusCodes.SERVICE_UNAVAILABLE);
    return {
      signature: crypto.createHmac('sha256', key.secret).update(payload).digest('hex'),
      keyFingerprint: key.fingerprint,
      keyVersion: key.version,
    };
  }
}

export const attestationKeyService = new AttestationKeyService();
