// A link that can only save a card for one conversion.
//
// The token binds the org, the Stripe customer, the recipient, and the
// conversion id, and it expires. It does not start apply, and it is not a
// Checkout session: each click creates a new session, so Stripe's 24-hour
// session expiry does not decide whether the link still works.

import { createHmac, timingSafeEqual } from 'node:crypto';

import { canonicalJson } from './contract-conversion-charges.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';

export const CARD_SETUP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CARD_SETUP_PURPOSE = 'save_card';

export const CARD_SETUP_CONSENT =
  'By saving this card, you agree that Fil One will charge it without you present for contract fees and overage.';

export interface CardSetupToken {
  purpose: typeof CARD_SETUP_PURPOSE;
  orgId: string;
  customerId: string;
  recipient: string;
  conversionId: string;
  /** Binds the link to one preview. A refreshed preview makes older links fail. */
  previewHash: string;
  exp: number;
}

export function cardSetupRecipient(record: ConversionRecord): string {
  return record.material.extras.billingEmail ?? record.material.snapshot.storedStripeCustomerId;
}

export function signCardSetupToken(token: CardSetupToken, secret: string): string {
  if (!usableCardSecret(secret)) {
    throw new Error('Card setup is not available.');
  }
  const body = Buffer.from(canonicalJson(token)).toString('base64url');
  const mac = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verifyCardSetupToken(
  token: string,
  secret: string,
  now: Date,
): CardSetupToken | undefined {
  if (!usableCardSecret(secret)) return undefined;
  const parts = token.split('.');
  if (parts.length !== 2) return undefined;
  const [body, mac] = parts;
  if (!body || !mac) return undefined;
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const got = Buffer.from(mac);
  const want = Buffer.from(expected);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  const parsed = parseToken(body);
  if (!parsed || parsed.exp <= Math.floor(now.getTime() / 1000)) return undefined;
  return parsed;
}

export function cardSetupLink(input: {
  secret: string | undefined;
  baseUrl: string | undefined;
  enabled: boolean;
  record: ConversionRecord;
  now: Date;
}): string | null {
  if (!input.enabled || !usableCardSecret(input.secret) || !input.baseUrl) return null;
  if (!input.record.material.card.held || input.record.cardPaymentMethodId) return null;
  if (!isOpenConversion(input.record.state)) return null;
  if (
    cardLinkExpiry(input.record.previewExpiresAt, input.now) <=
    Math.floor(input.now.getTime() / 1000)
  ) {
    return null;
  }
  if (!usableCardSecret(input.secret)) return null;
  const token = signCardSetupToken(
    {
      purpose: CARD_SETUP_PURPOSE,
      orgId: input.record.orgId,
      customerId: input.record.material.snapshot.storedStripeCustomerId,
      recipient: cardSetupRecipient(input.record),
      conversionId: input.record.conversionId,
      previewHash: input.record.previewHash,
      exp: cardLinkExpiry(input.record.previewExpiresAt, input.now),
    },
    input.secret,
  );
  const base = input.baseUrl.replace(/\/$/, '');
  return `${base}/api/billing/contract-card-setup?token=${encodeURIComponent(token)}`;
}

function usableCardSecret(secret: string | undefined): secret is string {
  const trimmed = secret?.trim();
  return Boolean(trimmed && trimmed !== 'unset');
}

function cardLinkExpiry(previewExpiresAt: string, now: Date): number {
  const ttl = Math.floor((now.getTime() + CARD_SETUP_TOKEN_TTL_MS) / 1000);
  const previewEnd = Math.floor(Date.parse(previewExpiresAt) / 1000);
  if (!Number.isFinite(previewEnd)) return ttl;
  return Math.min(ttl, previewEnd);
}

function isOpenConversion(state: ConversionRecord['state']): boolean {
  return state === 'previewed' || state === 'applying' || state === 'failed';
}

function parseToken(body: string): CardSetupToken | undefined {
  try {
    const value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CardSetupToken;
    if (value.purpose !== CARD_SETUP_PURPOSE) return undefined;
    if (
      !value.orgId ||
      !value.customerId ||
      !value.recipient ||
      !value.conversionId ||
      !value.previewHash
    )
      return undefined;
    if (!Number.isInteger(value.exp)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}
