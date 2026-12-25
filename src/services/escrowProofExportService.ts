import QRCode from 'qrcode';
import { EscrowVerificationResponse } from '../interfaces/escrowVerification';
import AppError from '../utils/AppError';
import { StatusCodes } from 'http-status-codes';

function pdfEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export class EscrowProofExportService {
  async renderPdf(escrowId: string, verification: EscrowVerificationResponse, publicUrl: string): Promise<Buffer> {
    if (!escrowId || !verification) throw new AppError('Escrow proof is unavailable for export.', StatusCodes.NOT_FOUND, true, 'PROOF_EXPORT_UNAVAILABLE');
    const qrDataUrl = await QRCode.toDataURL(publicUrl, { errorCorrectionLevel: 'M', margin: 1 });
    const lines = [
      'SwiftChain Escrow Proof',
      `Escrow: ${escrowId}`,
      `Network: ${verification.network}`,
      `Status: ${verification.status}`,
      `Amount: ${verification.balances.amount} ${verification.balances.assetCode}`,
      `Ledger: ${verification.proof.ledger ?? 'unknown'}`,
      `Transaction: ${verification.proof.transactionHash ?? 'unknown'}`,
      `Verified at: ${verification.timestamps.verifiedAt}`,
      `Verification URL: ${publicUrl}`,
      `QR payload: ${qrDataUrl.slice(0, 80)}...`,
    ];
    const content = ['BT', '/F1 14 Tf', '72 740 Td', ...lines.map((line, index) => `${index ? '0 -22 Td ' : ''}(${pdfEscape(line)}) Tj`), 'ET'].join('\n');
    const objects = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
      `5 0 obj << /Length ${Buffer.byteLength(content, 'utf8')} >> stream\n${content}\nendstream endobj`,
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const object of objects) {
      offsets.push(Buffer.byteLength(pdf, 'utf8'));
      pdf += `${object}\n`;
    }
    const xref = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n `).join('\n')}\ntrailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(pdf, 'utf8');
  }
}

export const escrowProofExportService = new EscrowProofExportService();
