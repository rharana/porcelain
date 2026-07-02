import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from './hmac.js';

const body = Buffer.from('{"hello":"world"}');
const sig = (secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('verifyWebhookSignature', () => {
  it('accepts a valid signature', () => {
    expect(verifyWebhookSignature(body, sig('s1'), ['s1'])).toBe(true);
  });

  it('accepts when any candidate secret matches', () => {
    expect(verifyWebhookSignature(body, sig('s2'), ['s1', 's2', 's3'])).toBe(true);
  });

  it('rejects a wrong secret', () => {
    expect(verifyWebhookSignature(body, sig('nope'), ['s1'])).toBe(false);
  });

  it('rejects a tampered body', () => {
    expect(verifyWebhookSignature(Buffer.from('{"hello":"mars"}'), sig('s1'), ['s1'])).toBe(false);
  });

  it('rejects missing or malformed headers', () => {
    expect(verifyWebhookSignature(body, undefined, ['s1'])).toBe(false);
    expect(verifyWebhookSignature(body, 'sha1=abc', ['s1'])).toBe(false);
    expect(verifyWebhookSignature(body, 'sha256=zzzz', ['s1'])).toBe(false);
  });

  it('rejects when no secrets are configured', () => {
    expect(verifyWebhookSignature(body, sig('s1'), [])).toBe(false);
  });
});
