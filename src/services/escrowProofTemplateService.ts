/**
 * escrowProofTemplateService.ts
 *
 * Renders a signed escrow proof attestation as a one-page PDF.
 *
 * No PDF dependency is added: the document is a minimal, valid PDF 1.4 file
 * assembled by hand (catalog / pages / page / content stream / base-14
 * fonts), and the scannable verification code is drawn as filled rectangles
 * from the module matrix of the existing `qrcode` dependency. Keeping the
 * renderer dependency-free means the export path cannot break on a native
 * PDF toolchain, and the output is byte-for-byte deterministic for a given
 * attestation, which makes it easy to test.
 */

import QRCode from 'qrcode';
import type { EscrowProofAttestation } from './escrowProofExportService';

// ─── Page geometry (A4, points) ───────────────────────────────────────────────

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 48;

// ─── Text helpers ─────────────────────────────────────────────────────────────

/** Escape a string for a PDF literal string and drop non-ASCII characters. */
function pdfText(value: string): string {
  return value
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/** Hard-wrap a long token (hash, address, URL) so it fits the page width. */
function wrap(value: string, maxChars: number): string[] {
  if (value.length <= maxChars) return [value];
  const lines: string[] = [];
  for (let i = 0; i < value.length; i += maxChars) {
    lines.push(value.slice(i, i + maxChars));
  }
  return lines;
}

function display(value: string | number | null | undefined): string {
  return value === null || value === undefined || value === '' ? '-' : String(value);
}

// ─── Template ─────────────────────────────────────────────────────────────────

interface TemplateLine {
  text: string;
  font: 'F1' | 'F2' | 'F3';
  size: number;
  /** Extra vertical space before this line, in points. */
  gapBefore?: number;
}

/**
 * Build the text lines of the proof document from the attestation. This is
 * the "template": presentation only — every value comes from the signed
 * payload, so what is printed is exactly what was signed.
 */
export function buildEscrowProofTemplateLines(attestation: EscrowProofAttestation): TemplateLine[] {
  const { payload } = attestation;
  const lines: TemplateLine[] = [
    { text: 'SwiftChain Escrow Proof', font: 'F2', size: 20 },
    {
      text: 'Signed attestation of escrow state at export time',
      font: 'F1',
      size: 10,
      gapBefore: 4,
    },
  ];

  const field = (label: string, value: string | number | null | undefined): void => {
    const wrapped = wrap(display(value), 72);
    lines.push({ text: `${label}: ${wrapped[0]}`, font: 'F3', size: 9.5, gapBefore: 3 });
    for (const rest of wrapped.slice(1)) {
      lines.push({ text: `  ${rest}`, font: 'F3', size: 9.5 });
    }
  };

  field('Escrow ID', payload.escrowId);
  field('Delivery ID', payload.deliveryId);
  field('Delivery status', payload.deliveryStatus);
  field('Escrow status', payload.status);
  field('Amount', `${payload.amount} ${payload.assetCode ?? ''}`.trim());
  field('Asset issuer', payload.assetIssuer);
  field('Contract ID', payload.contractId);
  field('Payer address', payload.payerAddress);
  field('Payee address', payload.payeeAddress);
  field('Locked at', payload.lockedAt);
  field('Lock transaction', payload.lockTransactionHash);
  field('Released at', payload.releasedAt);
  field('Release transaction', payload.releaseTransactionHash);
  field('Refunded at', payload.refundedAt);
  field('Refund transaction', payload.refundTransactionHash);
  if (payload.proofOfDelivery) {
    field('Proof-of-delivery hash', payload.proofOfDelivery.contentHash);
    field('Proof uploaded by', payload.proofOfDelivery.uploadedBy);
    field('Proof uploaded at', payload.proofOfDelivery.uploadedAt);
  }
  for (const tx of payload.transactions) {
    field(
      `Transaction (${tx.type})`,
      `${tx.hash}${tx.ledger !== null ? ` @ ledger ${tx.ledger}` : ''}`,
    );
  }
  field('Exported at', payload.exportedAt);
  field('Exported by', payload.exportedBy);
  field('Signature algorithm', attestation.algorithm);
  field('Signature (HMAC-SHA256)', attestation.signature);

  lines.push({
    text: 'Scan the code below to verify this proof against the public',
    font: 'F1',
    size: 10,
    gapBefore: 14,
  });
  lines.push({ text: 'verification endpoint:', font: 'F1', size: 10 });
  for (const part of wrap(attestation.verificationUrl, 88)) {
    lines.push({ text: part, font: 'F3', size: 7.5, gapBefore: 2 });
  }
  return lines;
}

// ─── PDF assembly ─────────────────────────────────────────────────────────────

/** Draw the QR module matrix as filled squares; returns content-stream ops. */
function qrDrawingOps(verificationUrl: string, originX: number, topY: number): string[] {
  const qr = QRCode.create(verificationUrl, { errorCorrectionLevel: 'M' });
  const modules = qr.modules;
  const quietZone = 4;
  const totalModules = modules.size + quietZone * 2;
  const targetSize = 150;
  const cell = targetSize / totalModules;
  const ops: string[] = [
    // White background including the quiet zone scanners need.
    `1 1 1 rg ${originX.toFixed(2)} ${(topY - targetSize).toFixed(2)} ` +
      `${targetSize} ${targetSize} re f`,
    '0 0 0 rg',
  ];
  for (let row = 0; row < modules.size; row += 1) {
    for (let col = 0; col < modules.size; col += 1) {
      if (!modules.get(row, col)) continue;
      const x = originX + (col + quietZone) * cell;
      // PDF y grows upwards; QR rows grow downwards.
      const y = topY - (row + quietZone + 1) * cell;
      ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f`);
    }
  }
  return ops;
}

function buildContentStream(attestation: EscrowProofAttestation): string {
  const ops: string[] = [];
  let y = PAGE_HEIGHT - MARGIN;
  for (const line of buildEscrowProofTemplateLines(attestation)) {
    y -= (line.gapBefore ?? 0) + line.size * 1.35;
    ops.push(
      `BT /${line.font} ${line.size} Tf ${MARGIN} ${y.toFixed(2)} Td (${pdfText(line.text)}) Tj ET`,
    );
  }
  const qrTop = y - 18;
  ops.push(...qrDrawingOps(attestation.verificationUrl, MARGIN, qrTop));
  ops.push(
    `BT /F1 8 Tf ${MARGIN + 166} ${(qrTop - 80).toFixed(2)} Td ` +
      `(Verification code links to the public proof endpoint.) Tj ET`,
  );
  return ops.join('\n');
}

/**
 * Render the attestation to a single-page PDF buffer.
 *
 * Objects: 1 catalog, 2 pages, 3 page, 4 content stream, 5-7 fonts
 * (Helvetica, Helvetica-Bold, Courier). The xref table is computed from
 * actual byte offsets, so the file opens in strict readers.
 */
export function renderEscrowProofPdf(attestation: EscrowProofAttestation): Buffer {
  const content = buildContentStream(attestation);
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      '/Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf +=
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

export class EscrowProofTemplateService {
  renderPdf(attestation: EscrowProofAttestation): Buffer {
    return renderEscrowProofPdf(attestation);
  }
}

export const escrowProofTemplateService = new EscrowProofTemplateService();
export default escrowProofTemplateService;
