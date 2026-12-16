// Anchor, proration, overage rate, and the preview hash.
//
// The anchor is the 1st at 08:00 America/Phoenix (15:00 UTC). A signup on
// that morning, at or before 08:00, has no stub. Any later signup pays a
// day-prorated fee for the rest of that month, and a yearly contract's full
// year is the next automatic invoice on the 1st. A term of two or three years
// still invoices one year at each anniversary. It does not bill the term up front.

import { createHash } from 'node:crypto';

import {
  ANCHOR_HOUR_PHOENIX,
  PHOENIX_UTC_OFFSET_HOURS,
  refuseConversion,
  type CanonicalContractTerms,
  type ContractConversionExtras,
} from './contract-conversion-terms.ts';

export interface ContractAnchor {
  anchorAt: string;
  signingDate: string;
  stubDays: number;
  daysInMonth: number;
}

export interface ContractCharges {
  billingMode: 2 | 3 | 4 | 5 | 6;
  stubFeeCents: string;
  stubIncludedTb: string;
  /** The recurring fee for one full period, in cents. */
  periodFeeCents: string;
  overageCentsPerTbMonth: string;
  cancelAt: string | null;
  /** Decision 39. The term is this many whole years from the anchor. */
  termYears: 1 | 2 | 3;
  /** Anchor plus the term. A non-renewing contract cancels here unless it stops sooner. */
  termEndAt: string;
  /** Ninety days before the term end. Renewal is the term end itself. */
  renewalNoticeAt: string;
  /**
   * One period at a time from the anchor until the term end. A yearly price
   * bills one year on each anniversary, never the whole term up front.
   */
  termInvoices: { at: string; amountCents: string }[];
  /**
   * Days before the anchor, inside the signing month, that a comp waives.
   * Null when this is not a comp. The count is part of the preview hash.
   */
  comped: { from: string; through: string; days: number } | null;
  /** Stub when the signing month is prorated. Full period when the fee is not. */
  firstInvoiceKind: 'stub' | 'full_period';
  firstInvoice: {
    amountCents: string;
    lines: { kind: string; description: string; amountCents: string }[];
    heldAsDraft: true;
    dueDate: string | null;
    /** Service period the fee line has to cover, as ISO instants. */
    periodStart: string;
    periodEnd: string;
  };
  /** The next automatic invoice, when the first one is only the stub. */
  nextAutomatic: { at: string; amountCents: string; description: string } | null;
}

export function contractAnchor(now: Date): ContractAnchor {
  const parts = phoenixParts(now);
  const monthDays = daysInMonth(parts.year, parts.month);
  if (onAnchorBoundary(now, parts)) {
    return {
      anchorAt: phoenixInstant(parts.year, parts.month, 1, ANCHOR_HOUR_PHOENIX),
      signingDate: formatDay(parts),
      stubDays: 0,
      daysInMonth: monthDays,
    };
  }
  const next =
    parts.month === 12
      ? { year: parts.year + 1, month: 1 }
      : { year: parts.year, month: parts.month + 1 };
  return {
    anchorAt: phoenixInstant(next.year, next.month, 1, ANCHOR_HOUR_PHOENIX),
    signingDate: formatDay(parts),
    stubDays: monthDays - parts.day + 1,
    daysInMonth: monthDays,
  };
}

export function contractCharges(
  terms: CanonicalContractTerms,
  extras: ContractConversionExtras,
  anchor: ContractAnchor,
  now: Date,
): ContractCharges {
  const periodFeeCents = terms.amountCents;
  const stubFeeCents =
    terms.proration === 'none'
      ? '0'
      : prorateCents(terms.amountCents, terms.billingCadence, anchor);
  const overageCentsPerTbMonth = terms.overageEnabled
    ? (terms.overageCentsPerTbMonth ??
      derivedOverageCents(periodFeeCents, terms.billingCadence, extras.capTb))
    : '0';
  const stubIncludedTb = includedAllowance(terms, extras, anchor);
  const term = termPlan(terms, extras.termYears, anchor, now);
  return {
    billingMode: billingModeOf(terms),
    stubFeeCents,
    stubIncludedTb,
    periodFeeCents,
    overageCentsPerTbMonth,
    cancelAt: term.cancelAt,
    termYears: term.termYears,
    termEndAt: term.termEndAt,
    renewalNoticeAt: term.renewalNoticeAt,
    termInvoices: term.termInvoices,
    comped: compedInterval(extras.firstPeriod, anchor, extras.signingDate),
    firstInvoiceKind: invoiceKind(anchor.stubDays, terms.proration),
    ...invoicePlan({
      terms,
      anchor,
      stubFeeCents,
      periodFeeCents,
      stubIncludedTb,
      now,
      cancelAt: term.cancelAt,
      kind: invoiceKind(anchor.stubDays, terms.proration),
    }),
  };
}

function invoiceKind(
  stubDays: number,
  proration: CanonicalContractTerms['proration'],
): 'stub' | 'full_period' {
  // A stub that rounds to zero cents is still a stub. Full period is only the
  // anchor morning itself, or a comp, which has no proration.
  if (stubDays === 0 || proration === 'none') return 'full_period';
  return 'stub';
}

function invoicePlan(input: {
  terms: CanonicalContractTerms;
  anchor: ContractAnchor;
  stubFeeCents: string;
  periodFeeCents: string;
  stubIncludedTb: string;
  now: Date;
  cancelAt: string | null;
  kind: 'stub' | 'full_period';
}): Pick<ContractCharges, 'firstInvoice' | 'nextAutomatic'> {
  const { terms, anchor, stubFeeCents, periodFeeCents, stubIncludedTb, now, cancelAt, kind } =
    input;
  const dueDate = dueDateFor(terms, anchor, now, kind);
  const period = servicePeriod(terms, anchor, kind);
  if (kind === 'full_period') {
    return {
      firstInvoice: {
        amountCents: periodFeeCents,
        heldAsDraft: true,
        dueDate,
        periodStart: period.start,
        periodEnd: period.end,
        lines: [
          {
            kind: 'period_fee',
            description: periodDescription(terms),
            amountCents: periodFeeCents,
          },
        ],
      },
      nextAutomatic: followingInvoice(
        period.end,
        periodFeeCents,
        periodDescription(terms),
        cancelAt,
      ),
    };
  }
  return {
    firstInvoice: {
      amountCents: stubFeeCents,
      heldAsDraft: true,
      dueDate,
      periodStart: period.start,
      periodEnd: period.end,
      lines: [
        {
          kind: 'stub',
          description: stubDescription(terms, anchor, stubIncludedTb),
          amountCents: stubFeeCents,
        },
      ],
    },
    nextAutomatic: followingInvoice(
      anchor.anchorAt,
      periodFeeCents,
      periodDescription(terms),
      cancelAt,
    ),
  };
}

function followingInvoice(
  at: string,
  amountCents: string,
  description: string,
  cancelAt: string | null,
): ContractCharges['nextAutomatic'] {
  if (cancelAt !== null && at >= cancelAt) return null;
  return { at, amountCents, description };
}

function stubDescription(
  terms: CanonicalContractTerms,
  anchor: ContractAnchor,
  includedTb: string,
): string {
  const days = `Contract fee for the rest of the signing month (${anchor.stubDays}/${anchor.daysInMonth} days)`;
  if (!terms.overageEnabled) return days;
  return `${days}, includes ${includedTb} TB`;
}

function periodDescription(terms: CanonicalContractTerms): string {
  return terms.billingCadence === 'annual'
    ? 'Contract fee for the year from the 1st'
    : 'Contract fee for the month';
}

function termPlan(
  terms: CanonicalContractTerms,
  termYears: 1 | 2 | 3,
  anchor: ContractAnchor,
  now: Date,
): {
  cancelAt: string | null;
  termYears: 1 | 2 | 3;
  termEndAt: string;
  renewalNoticeAt: string;
  termInvoices: { at: string; amountCents: string }[];
} {
  const termEndAt = addUtcMonths(anchor.anchorAt, termYears * 12);
  const termEndDay = termEndAt.slice(0, 10);
  if (
    terms.contractEndDate !== termEndDay &&
    terms.contractEndDate !== previousUtcDay(termEndDay)
  ) {
    refuseConversion(
      'invalid_input',
      'contractEndDate must be the billing anchor plus the term, or the day before.',
    );
  }
  const stopAt = terms.stopDate === null ? null : phoenixInstantFromDay(terms.stopDate);
  assertStop({
    stopAt,
    anchorAt: anchor.anchorAt,
    termEndAt,
    cadence: terms.billingCadence,
    termYears,
  });
  const cancelAt = terms.autoRenew ? null : (stopAt ?? termEndAt);
  if (cancelAt !== null && cancelAt <= now.toISOString()) {
    refuseConversion('invalid_input', 'stopDate is already past.');
  }
  const count = terms.billingCadence === 'annual' ? termYears : termYears * 12;
  const termInvoices = Array.from({ length: count }, (_, index) => ({
    at: periodAt(anchor.anchorAt, index, terms.billingCadence),
    amountCents: terms.amountCents,
  })).filter((invoice) => stopAt === null || invoice.at < stopAt);
  return {
    cancelAt,
    termYears,
    termEndAt,
    renewalNoticeAt: new Date(Date.parse(termEndAt) - 90 * 24 * 60 * 60 * 1000).toISOString(),
    termInvoices,
  };
}

function assertStop(input: {
  stopAt: string | null;
  anchorAt: string;
  termEndAt: string;
  cadence: 'monthly' | 'annual';
  termYears: 1 | 2 | 3;
}): void {
  const { stopAt, anchorAt, termEndAt, cadence, termYears } = input;
  if (stopAt === null) return;
  if (stopAt < anchorAt) {
    refuseConversion('invalid_input', 'stopDate must be on or after the billing anchor.');
  }
  if (stopAt > termEndAt) {
    refuseConversion('invalid_input', 'stopDate must fall on or before the term end.');
  }
  if (stopAt <= anchorAt) {
    refuseConversion('invalid_input', 'stopDate must be after the first paid period.');
  }
  const count = cadence === 'annual' ? termYears : termYears * 12;
  const boundaries = [
    ...Array.from({ length: count }, (_, index) => periodAt(anchorAt, index, cadence)),
    termEndAt,
  ];
  if (!boundaries.includes(stopAt)) {
    refuseConversion('invalid_input', 'stopDate must be a period boundary.');
  }
}

/**
 * Days a comp waives, from the approved signing date through the day before
 * the anchor. The preview clock is not that date.
 */
function compedInterval(
  firstPeriod: ContractConversionExtras['firstPeriod'],
  anchor: ContractAnchor,
  signingDate: string | undefined,
): { from: string; through: string; days: number } | null {
  if (firstPeriod !== 'comp') return null;
  if (!signingDate) {
    refuseConversion('invalid_input', 'signingDate is required when the first period is comped.');
  }
  const through = previousUtcDay(anchor.anchorAt.slice(0, 10));
  if (signingDate > through || signingDate.slice(0, 7) !== through.slice(0, 7)) {
    refuseConversion(
      'invalid_input',
      'signingDate must fall in the month before the billing anchor.',
    );
  }
  const fromDay = Number(signingDate.slice(8, 10));
  const throughDay = Number(through.slice(8, 10));
  return { from: signingDate, through, days: throughDay - fromDay + 1 };
}

function previousUtcDay(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  const value = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, date ?? 1));
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function periodAt(anchorAt: string, index: number, cadence: 'monthly' | 'annual'): string {
  return addUtcMonths(anchorAt, index * (cadence === 'annual' ? 12 : 1));
}

function addUtcMonths(iso: string, months: number): string {
  const date = new Date(iso);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString();
}

function dueDateFor(
  terms: CanonicalContractTerms,
  anchor: ContractAnchor,
  now: Date,
  kind: 'stub' | 'full_period',
): string | null {
  if (terms.daysUntilDue === null) return null;
  // A full period is dated from the morning Stripe will invoice, including a comp.
  const base = kind === 'full_period' ? Date.parse(anchor.anchorAt) : now.getTime();
  return new Date(base + terms.daysUntilDue * 24 * 60 * 60 * 1000).toISOString();
}

function servicePeriod(
  terms: CanonicalContractTerms,
  anchor: ContractAnchor,
  kind: 'stub' | 'full_period',
): { start: string; end: string } {
  if (kind === 'full_period') {
    return {
      start: anchor.anchorAt,
      end: periodAt(anchor.anchorAt, 1, terms.billingCadence),
    };
  }
  const [year, month, day] = anchor.signingDate.split('-').map(Number);
  return {
    start: phoenixInstant(year ?? 0, month ?? 1, day ?? 1, 0),
    end: anchor.anchorAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function billingModeOf(terms: CanonicalContractTerms): 2 | 3 | 4 | 5 | 6 {
  if (!terms.overageEnabled) return 6;
  if (terms.collectionMethod === 'send_invoice') return terms.billingCadence === 'annual' ? 2 : 3;
  return terms.billingCadence === 'annual' ? 4 : 5;
}

export function feeLookupKey(terms: CanonicalContractTerms): string {
  const interval = terms.billingCadence === 'annual' ? 'year' : 'month';
  return `filone_contract_fee_${terms.currency}_${interval}_${terms.amountCents}`.slice(0, 200);
}

export function overageLookupKey(
  terms: CanonicalContractTerms,
  capTb: string,
  rateCents: string,
  meterId: string,
): string {
  const cap = capTb.replaceAll('.', 'p');
  return `filone_contract_overage_${terms.currency}_${meterId}_${rateCents}_${cap}`.slice(0, 200);
}

/** sha256 hex of the material. Key order is fixed by sorting. */
export function hashContractPreview(material: unknown): string {
  return createHash('sha256').update(canonicalJson(material)).digest('hex');
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortKeys(value[key]);
  return sorted;
}

function prorateCents(
  amountCents: string,
  cadence: 'monthly' | 'annual',
  anchor: ContractAnchor,
): string {
  if (anchor.stubDays === 0) return '0';
  const months = cadence === 'annual' ? 12n : 1n;
  return divideRoundHalfUp(
    BigInt(amountCents) * BigInt(anchor.stubDays),
    months * BigInt(anchor.daysInMonth),
  ).toString();
}

function derivedOverageCents(
  amountCents: string,
  cadence: 'monthly' | 'annual',
  capTb: string,
): string {
  const months = cadence === 'annual' ? 12n : 1n;
  const monthly = divideRoundHalfUp(BigInt(amountCents), months);
  return divideRoundHalfUp(monthly * 1_000_000n, decimalToMicros(capTb)).toString();
}

/**
 * Included storage for the stub month.
 *
 * Decision 37: an overage contract pays a day-prorated fee and keeps the full
 * monthly cap. Stripe's price cannot enforce a smaller stub cap. With overage
 * off there is nothing to meter, so the preview still shows the day share.
 */
function includedAllowance(
  terms: CanonicalContractTerms,
  extras: ContractConversionExtras,
  anchor: ContractAnchor,
): string {
  if (terms.proration === 'none' || anchor.stubDays === 0) return '0';
  if (terms.overageEnabled) return extras.capTb;
  return prorateDecimal(extras.capTb, anchor.stubDays, anchor.daysInMonth);
}

function prorateDecimal(capTb: string, stubDays: number, days: number): string {
  const micros = divideRoundHalfUp(decimalToMicros(capTb) * BigInt(stubDays), BigInt(days));
  return microsToDecimal(micros);
}

function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

function decimalToMicros(value: string): bigint {
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole ?? '0') * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
}

function microsToDecimal(micros: bigint): string {
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole}.${frac}`;
}

function phoenixInstant(year: number, month: number, day: number, hour: number): string {
  return new Date(
    Date.UTC(year, month - 1, day, hour + PHOENIX_UTC_OFFSET_HOURS, 0, 0),
  ).toISOString();
}

function phoenixInstantFromDay(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return phoenixInstant(year ?? 0, month ?? 1, date ?? 1, ANCHOR_HOUR_PHOENIX);
}

/**
 * One period after the contract anchor.
 *
 * Stripe's billing_cycle_anchor is the contract anchor itself. This instant is
 * the end of that first period, and the next automatic invoice. An anchor a
 * further period out is past the next natural billing date once the monthly
 * meter is on the subscription.
 */
export function subscriptionBillingAnchor(
  anchorAt: string,
  cadence: 'monthly' | 'annual',
  nextAutomaticAt: string | null,
): string {
  if (nextAutomaticAt) return nextAutomaticAt;
  const date = new Date(anchorAt);
  date.setUTCMonth(date.getUTCMonth() + (cadence === 'annual' ? 12 : 1));
  return date.toISOString();
}

interface PhoenixParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function phoenixParts(now: Date): PhoenixParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Phoenix',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const bag = Object.fromEntries(fmt.formatToParts(now).map((part) => [part.type, part.value]));
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour) % 24,
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

/**
 * The 1st at the exact 08:00:00.000 Phoenix instant, and any earlier time that
 * morning. A millisecond later is after the anchor. The stored instant is that
 * boundary, not the clock's own timestamp.
 */
function onAnchorBoundary(now: Date, parts: PhoenixParts): boolean {
  if (parts.day !== 1) return false;
  const boundary = Date.parse(phoenixInstant(parts.year, parts.month, 1, ANCHOR_HOUR_PHOENIX));
  return now.getTime() <= boundary;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatDay(parts: PhoenixParts): string {
  const month = String(parts.month).padStart(2, '0');
  const day = String(parts.day).padStart(2, '0');
  return `${parts.year}-${month}-${day}`;
}
