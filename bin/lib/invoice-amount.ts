// How the operator script prints an invoice amount. Nothing here changes an invoice.

import type { ContractOpenInvoice } from '@filone/backend/src/lib/contract-conversion.ts';

/**
 * Stripe's minor-unit exponent. Most currencies use 2. The zero-decimal and
 * three-decimal sets are the ones Stripe bills that way. Anything else uses 2.
 *
 * ISK and UGX are left on the two-decimal path. Stripe's API still sends them
 * as two-decimal amounts (500 is 5.00), even though cash has no minor unit.
 */
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);
const CURRENCY_SYMBOLS: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥' };

/** `2500` USD is `$25.00 USD`. The amount argument is minor units. */
export function formatInvoiceAmount(amountMinor: number, currency: string): string {
  const code = currency.trim().toUpperCase();
  const digits = THREE_DECIMAL_CURRENCIES.has(code) ? 3 : ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
  const negative = amountMinor < 0;
  const abs = Math.abs(Math.trunc(amountMinor));
  const scale = 10 ** digits;
  const whole = Math.trunc(abs / scale);
  const fraction = digits === 0 ? '' : `.${String(abs % scale).padStart(digits, '0')}`;
  const symbol = CURRENCY_SYMBOLS[code] ?? '';
  return `${negative ? '-' : ''}${symbol}${whole}${fraction} ${code}`;
}

/** Lines the operator sees. Amounts are major units. Nothing here changes an invoice. */
export function describeOpenInvoices(invoices: ContractOpenInvoice[]): string[] {
  if (invoices.length === 0) return ['  invoices on this subscription: none'];
  return [
    '  invoices on this subscription (left as they are):',
    ...invoices.map((invoice) => {
      const due = invoice.dueDate ? `, due ${invoice.dueDate}` : '';
      const kind = invoice.status === 'draft' ? ', draft' : '';
      return `    ${invoice.id}: ${formatInvoiceAmount(invoice.amount, invoice.currency)}${due}${kind}`;
    }),
  ];
}
