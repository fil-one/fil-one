// Release collects a card invoice or sends an emailed one. An open unpaid
// card invoice is not recorded as released.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function collectInvoiceForRelease(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<{ id: string; status: string | null }> {
  const invoiceId = record.firstInvoice?.id;
  if (!invoiceId)
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  if (record.material.terms.collectionMethod === 'charge_automatically') {
    return collectCardInvoice(invoice, deps);
  }
  return sendEmailedInvoice(record, invoice, deps);
}

async function collectCardInvoice(
  invoice: { id: string; status: string | null },
  deps: ContractConversionDeps,
): Promise<{ id: string; status: string | null }> {
  let current = invoice;
  if (current.status === 'paid') return current;
  if (current.status === 'draft') {
    await deps.stripe.invoices.update(current.id, { auto_advance: true });
    current = await deps.stripe.invoices.finalizeInvoice(current.id);
  }
  if (current.status === 'open') current = await deps.stripe.invoices.pay(current.id);
  if (current.status !== 'paid') {
    refuseConversion(
      'invoice_unpaid',
      'The card invoice is not paid. It was not recorded as released.',
    );
  }
  return current;
}

async function sendEmailedInvoice(
  record: ConversionRecord,
  invoice: { id: string; status: string | null },
  deps: ContractConversionDeps,
): Promise<{ id: string; status: string | null }> {
  let current = invoice;
  if (current.status === 'draft') {
    await deps.stripe.invoices.update(current.id, { auto_advance: false });
    current = await deps.stripe.invoices.finalizeInvoice(current.id);
  }
  if (!record.firstInvoice?.sentAt) {
    current = await deps.stripe.invoices.sendInvoice(current.id);
  }
  return current;
}
