// The customer default card for a charge_automatically conversion.
//
// A stored intent whose live default is still the approved prior card is
// updated. A live default that already equals the intent is done. Any other
// live card is refused.

import { assertUsableDefaultCard, CARD_CHANGED_NEXT } from './contract-card-guard.ts';
import { rememberCardIntent } from './contract-conversion-card-intent.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { defaultPaymentMethodId } from './contract-conversion-load.ts';
import { recheckLiveSubscription } from './contract-conversion-recheck.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function setCustomerCard(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.terms.collectionMethod !== 'charge_automatically') return;
  await recheckLiveSubscription(record, deps);
  const methodId = record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId;
  if (!methodId) return;
  await assertUsableDefaultCard(record, deps);
  const prior = record.material.snapshot.defaultPaymentMethodId;
  const live = await stableCustomerDefault(record, deps);
  const decision = cardUpdateDecision(record.cardSetIntentId, methodId, prior, live);
  if (decision === 'done') {
    record.provenCardPaymentMethodId = methodId;
    return;
  }
  if (decision === 'refuse') {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
  if (record.cardSetIntentId !== methodId) {
    await storeCardIntent(record, deps, methodId);
  }
  const customerId = record.material.snapshot.storedStripeCustomerId;
  await deps.stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: methodId },
  });
  const confirmed = await deps.stripe.customers.retrieve(customerId);
  assertConfirmedCard(confirmed, methodId);
  record.provenCardPaymentMethodId = methodId;
}

async function storeCardIntent(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  methodId: string,
): Promise<void> {
  const intent = await rememberCardIntent(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    methodId,
    version: record.version,
  });
  if (intent === 'conflict') {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
  if (intent === 'stored') record.version += 1;
  if (intent === 'present') await copyStoredVersion(record, deps);
  record.cardSetIntentId = methodId;
}

function cardUpdateDecision(
  intent: string | undefined,
  methodId: string,
  prior: string | null,
  live: string | null,
): 'done' | 'update' | 'refuse' {
  if (intent === methodId && live === methodId) return 'done';
  if (intent === methodId && live === prior) return 'update';
  if (intent) return 'refuse';
  if (live === prior) return 'update';
  return 'refuse';
}

function assertConfirmedCard(
  confirmed: Awaited<ReturnType<ContractConversionDeps['stripe']['customers']['retrieve']>>,
  methodId: string,
): void {
  const deleted = 'deleted' in confirmed && confirmed.deleted === true;
  const confirmedId = deleted ? null : defaultPaymentMethodId(confirmed);
  if (confirmedId !== methodId || deleted) {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
  if (!deleted && confirmed.default_source) {
    refuseConversion(
      'legacy_card_source',
      'The customer has a legacy default source. Remove that source before applying this conversion.',
    );
  }
}

async function stableCustomerDefault(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<string | null> {
  const customerId = record.material.snapshot.storedStripeCustomerId;
  const seen: (string | null)[] = [];
  for (let read = 0; read < 3; read += 1) {
    const customer = await deps.stripe.customers.retrieve(customerId);
    if ('deleted' in customer && customer.deleted) {
      refuseConversion(
        'card_changed',
        `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
      );
    }
    if (customer.default_source) {
      refuseConversion(
        'legacy_card_source',
        'The customer has a legacy default source. Remove that source before applying this conversion.',
      );
    }
    seen.push(defaultPaymentMethodId(customer));
  }
  const [first, second, third] = seen;
  if (first !== second || second !== third) {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
  return third ?? null;
}

async function copyStoredVersion(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (fresh) record.version = fresh.version;
}
