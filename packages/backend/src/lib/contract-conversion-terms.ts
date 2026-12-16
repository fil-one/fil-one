// The conversion request, the charges it implies, and the preview hash.
//
// The dashboard's fourteen terms do not carry the commitment, the billing
// email, or tax. Those are extra fields on the request. The preview hash
// covers the fourteen fields and the extras, plus every charge and Stripe
// fact the preview computed, so an approval of the hash approves all of it.
//
// Phoenix is UTC−7 all year. The anchor is 08:00 there, which is 15:00 UTC,
// with no daylight-saving shift to account for.

export const CONTRACT_CONVERSION_METADATA_KEY = 'filone_conversion_id';
export const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
export const PHOENIX_UTC_OFFSET_HOURS = 7;
export const ANCHOR_HOUR_PHOENIX = 8;

export class ContractConversionRefused extends Error {
  readonly code: string;
  readonly attempt?: number;
  readonly reasons: { code: string; message: string }[];

  constructor(code: string, message: string, attempt?: number) {
    super(message);
    this.name = 'ContractConversionRefused';
    this.code = code;
    this.attempt = attempt;
    this.reasons = [{ code, message }];
  }
}

export function refuseConversion(code: string, message: string, attempt?: number): never {
  throw new ContractConversionRefused(code, message, attempt);
}

export interface ContractActor {
  id: string;
  email?: string;
}

export interface ContractTaxId {
  type: string;
  value: string;
}

/** The fourteen dashboard fields, after canonicalization. */
export interface CanonicalContractTerms {
  amountCents: string;
  currency: string;
  billingCadence: 'monthly' | 'annual';
  contractStartDate: string;
  contractEndDate: string;
  autoRenew: boolean;
  proration: 'create_prorations' | 'none' | 'always_invoice';
  overageEnabled: boolean;
  overageCentsPerTbMonth: string | null;
  collectionMethod: 'charge_automatically' | 'send_invoice';
  stripeSubscriptionId: string | null;
  daysUntilDue: number | null;
  stopDate: string | null;
  orderFormUrl: string;
}

/** Fields the fourteen-term hash does not carry. Part 4 adds them to the form. */
export interface ContractConversionExtras {
  billingEmail: string | null;
  taxId: ContractTaxId | null;
  /** Commitment or cap, in decimal terabytes. */
  capTb: string;
  feeKind: 'flat' | 'committed_tb';
  feeTiming: 'advance';
  /**
   * `comp` waives the stub. The first full-period invoice is the cycle invoice,
   * and it is held for release. Anything else prorates a mid-month fee.
   */
  firstPeriod: 'stub' | 'comp';
  /** Decision 39. One, two, or three whole years from the anchor. Default 1. */
  termYears: 1 | 2 | 3;
  /**
   * The approved signing day. A comp hashes its waived days from this date,
   * not from the day the preview happened to run.
   */
  signingDate?: string;
}

export interface ParsedConversionRequest {
  orgId: string;
  mode: 'create' | 'adopt';
  requester: ContractActor;
  terms: CanonicalContractTerms;
  extras: ContractConversionExtras;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INTEGER = /^(?:0|[1-9]\d*)$/;
const POSITIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]{1,251}$/;
const PRORATION = new Set(['create_prorations', 'none', 'always_invoice']);
const TERM_FIELDS = [
  'amountCents',
  'currency',
  'billingCadence',
  'contractStartDate',
  'contractEndDate',
  'autoRenew',
  'proration',
  'overageEnabled',
  'overageCentsPerTbMonth',
  'collectionMethod',
  'stripeSubscriptionId',
  'daysUntilDue',
  'stopDate',
  'orderFormUrl',
] as const;

export function parseConversionRequest(
  input: {
    orgId: string;
    mode: unknown;
    requester: ContractActor;
    terms: unknown;
    billingEmail: unknown;
    taxId: unknown;
    capTb: unknown;
    feeKind: unknown;
    feeTiming: unknown;
    firstPeriod?: unknown;
    termYears?: unknown;
    signingDate?: unknown;
  },
  now: Date,
): ParsedConversionRequest {
  const orgId = input.orgId.trim();
  if (!orgId || orgId.includes('#')) refuseConversion('invalid_input', 'orgId is required.');
  const terms = parseTerms(input.terms);
  const mode = parseMode(input.mode, terms.stripeSubscriptionId);
  const extras = parseExtras(input, terms, mode);
  assertSchedule(terms, mode, now, extras.firstPeriod);
  return { orgId, mode, requester: input.requester, terms, extras };
}

function parseMode(mode: unknown, stripeSubscriptionId: string | null): 'create' | 'adopt' {
  if (mode !== 'create' && mode !== 'adopt') {
    refuseConversion('invalid_input', 'mode must be create or adopt.');
  }
  const derived = stripeSubscriptionId === null ? 'create' : 'adopt';
  if (mode !== derived) {
    refuseConversion(
      'mode_disagrees_with_subscription',
      'mode create requires a null stripeSubscriptionId. mode adopt requires sub_.',
    );
  }
  return mode;
}

function parseExtras(
  input: {
    billingEmail: unknown;
    taxId: unknown;
    capTb: unknown;
    feeKind: unknown;
    feeTiming: unknown;
    firstPeriod?: unknown;
    termYears?: unknown;
    signingDate?: unknown;
  },
  terms: CanonicalContractTerms,
  mode: 'create' | 'adopt',
): ContractConversionExtras {
  if (input.feeTiming === 'arrears') {
    refuseConversion(
      'arrears_not_supported',
      'Arrears billing is out of v1. Do it by hand, then adopt.',
    );
  }
  if (input.feeTiming !== 'advance') {
    refuseConversion('invalid_input', 'feeTiming must be advance or arrears.');
  }
  if (input.feeKind !== 'flat' && input.feeKind !== 'committed_tb') {
    refuseConversion('invalid_input', 'feeKind must be flat or committed_tb.');
  }
  if (typeof input.capTb !== 'string' || !isWholeGbCap(input.capTb)) {
    refuseConversion('invalid_input', 'capTb must be a positive whole number of gigabytes.');
  }
  const billingEmail = parseBillingEmail(input.billingEmail, terms.collectionMethod);
  const signingDate = parseSigningDate(input.signingDate);
  return {
    billingEmail,
    taxId: parseTaxId(input.taxId),
    capTb: input.capTb,
    feeKind: input.feeKind,
    feeTiming: 'advance',
    firstPeriod: parseFirstPeriod(input.firstPeriod, mode, terms),
    termYears: parseTermYears(input.termYears),
    ...(signingDate ? { signingDate } : {}),
  };
}

function parseSigningDate(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireDay(value, 'signingDate');
}

function parseTermYears(value: unknown): 1 | 2 | 3 {
  if (value === undefined) return 1;
  if (value === 1 || value === 2 || value === 3) return value;
  refuseConversion('invalid_input', 'termYears must be 1, 2, or 3.');
}

/** A cap is stored in terabytes and billed in whole gigabytes (0.001 TB). */
function isWholeGbCap(capTb: string): boolean {
  if (!POSITIVE_DECIMAL.test(capTb)) return false;
  const [whole, frac = ''] = capTb.split('.');
  // A digit past the third decimal is a fraction of a gigabyte. Do not drop it.
  if (/[1-9]/.test(frac.slice(3))) return false;
  const micros = BigInt(whole || '0') * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
  if (micros <= 0n || (micros * 1000n) % 1_000_000n !== 0n) return false;
  // Gigabytes and the byte count they stand for both have to fit in a safe
  // integer. A larger cap would not survive as an exact number.
  const gigabytes = micros / 1000n;
  const bytes = gigabytes * 1_000_000_000n;
  return gigabytes <= BigInt(Number.MAX_SAFE_INTEGER) && bytes <= BigInt(Number.MAX_SAFE_INTEGER);
}

/** An allowlist entry is an org id, or orgId:subscriptionId for one subscription. */
export function isCompAllowlisted(
  allowlist: readonly string[],
  orgId: string,
  subscriptionId: string | null,
): boolean {
  return allowlist.some((entry) => {
    const trimmed = entry.trim();
    if (trimmed === orgId) return true;
    return subscriptionId !== null && trimmed === `${orgId}:${subscriptionId}`;
  });
}

function parseFirstPeriod(
  value: unknown,
  mode: 'create' | 'adopt',
  terms: CanonicalContractTerms,
): 'stub' | 'comp' {
  if (value === undefined) return 'stub';
  if (value !== 'comp')
    refuseConversion('invalid_input', 'firstPeriod must be comp when it is set.');
  if (mode !== 'adopt' || terms.proration !== 'none') {
    refuseConversion(
      'comp_not_allowed',
      'A comp first period is an adopted subscription with proration none.',
    );
  }
  return 'comp';
}

function parseBillingEmail(
  value: unknown,
  collectionMethod: CanonicalContractTerms['collectionMethod'],
): string | null {
  if (value === null) {
    if (collectionMethod === 'send_invoice') {
      refuseConversion('billing_email_required', 'An emailed invoice needs a billing email.');
    }
    return null;
  }
  if (typeof value !== 'string' || !value.includes('@') || /\s/.test(value)) {
    refuseConversion('invalid_input', 'billingEmail must be an email address or null.');
  }
  if (collectionMethod === 'send_invoice' && value.trim() === '') {
    refuseConversion('billing_email_required', 'An emailed invoice needs a billing email.');
  }
  return value.trim();
}

function parseTaxId(value: unknown): ContractTaxId | null {
  if (value === null) return null;
  if (!isRecord(value)) refuseConversion('invalid_input', 'taxId must be an object or null.');
  if (typeof value.type !== 'string' || value.type.trim() === '') {
    refuseConversion('invalid_input', 'taxId.type is required when taxId is set.');
  }
  if (typeof value.value !== 'string' || value.value.trim() === '') {
    refuseConversion('invalid_input', 'taxId.value is required when taxId is set.');
  }
  const unknown = Object.keys(value).filter((key) => key !== 'type' && key !== 'value');
  if (unknown.length > 0)
    refuseConversion('invalid_input', `Unknown taxId field: ${unknown.join(', ')}.`);
  return { type: value.type.trim(), value: value.value.trim() };
}

function assertSchedule(
  terms: CanonicalContractTerms,
  mode: 'create' | 'adopt',
  now: Date,
  firstPeriod: 'stub' | 'comp',
): void {
  if (terms.contractStartDate <= utcDay(now)) return;
  // A comp may start on the coming anchor day. Any other future start is out of v1.
  if (mode === 'adopt' && firstPeriod === 'comp') return;
  refuseConversion(
    'future_service_start',
    'A future service start is out of v1. Do it by hand, then adopt.',
  );
}

function parseTerms(value: unknown): CanonicalContractTerms {
  if (!isRecord(value)) refuseConversion('invalid_input', 'terms must be an object.');
  const unknown = Object.keys(value).filter(
    (key) => !TERM_FIELDS.includes(key as (typeof TERM_FIELDS)[number]),
  );
  if (unknown.length > 0)
    refuseConversion('invalid_input', `Unknown terms field: ${unknown.join(', ')}.`);
  const collectionMethod = parseCollection(value.collectionMethod);
  const billingCadence = parseCadence(value.billingCadence);
  const amountCents = requireIntegerString(value.amountCents, 'amountCents');
  const dates = parseDates(value);
  const overage = parseOverage(value);
  const proration = parseProration(value.proration);
  const stripeSubscriptionId = parseSubscriptionId(value.stripeSubscriptionId);
  const daysUntilDue = parseDaysUntilDue(value.daysUntilDue, collectionMethod);
  const stopDate = parseStop(value.stopDate, value.autoRenew, dates);
  if (typeof value.orderFormUrl !== 'string' || !isHttps(value.orderFormUrl)) {
    refuseConversion('invalid_input', 'orderFormUrl must be an https URL.');
  }
  if (typeof value.autoRenew !== 'boolean')
    refuseConversion('invalid_input', 'autoRenew must be a boolean.');
  return {
    amountCents,
    currency: parseCurrency(value.currency),
    billingCadence,
    contractStartDate: dates.start,
    contractEndDate: dates.end,
    autoRenew: value.autoRenew,
    proration,
    overageEnabled: overage.enabled,
    overageCentsPerTbMonth: overage.rate,
    collectionMethod,
    stripeSubscriptionId,
    daysUntilDue,
    stopDate,
    orderFormUrl: value.orderFormUrl,
  };
}

function parseCollection(value: unknown): CanonicalContractTerms['collectionMethod'] {
  if (value === undefined || value === null) {
    refuseConversion('collection_method_required', 'collectionMethod is required.');
  }
  if (value !== 'charge_automatically' && value !== 'send_invoice') {
    refuseConversion(
      'invalid_input',
      'collectionMethod must be charge_automatically or send_invoice.',
    );
  }
  return value;
}

function parseCadence(value: unknown): 'monthly' | 'annual' {
  if (value === 'quarterly' || value === 'one_time' || value === 'once') {
    refuseConversion('cadence_not_supported', 'Quarterly and one-time cadences are refused.');
  }
  if (value !== 'monthly' && value !== 'annual') {
    refuseConversion('cadence_not_supported', 'billingCadence must be monthly or annual.');
  }
  return value;
}

function parseCurrency(value: unknown): string {
  if (value !== 'usd') refuseConversion('invalid_input', 'currency must be usd.');
  return 'usd';
}

function parseDates(value: Record<string, unknown>): { start: string; end: string } {
  const start = requireDay(value.contractStartDate, 'contractStartDate');
  const end = requireDay(value.contractEndDate, 'contractEndDate');
  if (end <= start)
    refuseConversion('invalid_input', 'contractEndDate must be after contractStartDate.');
  return { start, end };
}

function parseOverage(value: Record<string, unknown>): { enabled: boolean; rate: string | null } {
  if (typeof value.overageEnabled !== 'boolean') {
    refuseConversion('invalid_input', 'overageEnabled must be a boolean.');
  }
  if (!value.overageEnabled) {
    if (value.overageCentsPerTbMonth !== null) {
      refuseConversion('invalid_input', 'overageCentsPerTbMonth must be null when overage is off.');
    }
    return { enabled: false, rate: null };
  }
  if (value.overageCentsPerTbMonth === null) return { enabled: true, rate: null };
  return {
    enabled: true,
    rate: requireIntegerString(value.overageCentsPerTbMonth, 'overageCentsPerTbMonth'),
  };
}

function parseProration(value: unknown): CanonicalContractTerms['proration'] {
  if (typeof value !== 'string' || !PRORATION.has(value)) {
    refuseConversion(
      'invalid_input',
      'proration must be create_prorations, none, or always_invoice.',
    );
  }
  return value as CanonicalContractTerms['proration'];
}

function parseSubscriptionId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !SUBSCRIPTION_ID.test(value)) {
    refuseConversion(
      'invalid_subscription_id',
      'stripeSubscriptionId must be null or sub_ plus letters and digits.',
    );
  }
  return value;
}

function parseDaysUntilDue(
  value: unknown,
  collectionMethod: CanonicalContractTerms['collectionMethod'],
): number | null {
  if (collectionMethod === 'charge_automatically') {
    if (value !== null) refuseConversion('invalid_input', 'daysUntilDue must be null for a card.');
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 365) {
    refuseConversion('invalid_input', 'daysUntilDue must be from 1 to 365 for an emailed invoice.');
  }
  return value;
}

function parseStop(
  value: unknown,
  autoRenew: unknown,
  dates: { start: string; end: string },
): string | null {
  if (autoRenew === true) {
    if (value !== null)
      refuseConversion('invalid_input', 'stopDate must be null when autoRenew is true.');
    return null;
  }
  if (autoRenew !== false) return null;
  // No stop date means the contract stops at the term end (anchor plus the term).
  if (value === null) return null;
  const stop = requireDay(value, 'stopDate');
  if (stop < dates.start || stop > dates.end) {
    refuseConversion('invalid_input', 'stopDate must fall inside the contract term.');
  }
  return stop;
}

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function requireDay(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DAY.test(value)) {
    refuseConversion('invalid_input', `${field} must be a UTC day (YYYY-MM-DD).`);
  }
  const [year, month, day] = value.split('-').map(Number);
  const check = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1));
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== value) {
    refuseConversion('invalid_input', `${field} is not a real calendar day.`);
  }
  return value;
}

function requireIntegerString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !INTEGER.test(value)) {
    refuseConversion('invalid_input', `${field} must be a decimal string of integer cents.`);
  }
  return value;
}

function isHttps(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
