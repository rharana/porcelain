import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verify a GitHub webhook signature (X-Hub-Signature-256: "sha256=<hex>").
 * Tries every candidate secret; comparison is constant-time per candidate.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secrets: string[],
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const presented = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  if (presented.length !== 32) return false;

  let ok = false;
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    // No early exit: evaluate every candidate to keep timing independent
    // of which secret (if any) matches.
    if (timingSafeEqual(expected, presented)) ok = true;
  }
  return ok;
}
