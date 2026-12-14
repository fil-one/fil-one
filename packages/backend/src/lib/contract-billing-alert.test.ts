import { describe, expect, it, vi } from 'vitest';

import { alertContractBillingIssue, ContractBillingAlertKind } from './contract-billing-alert.ts';

describe('alertContractBillingIssue', () => {
  it('logs the alert and does not throw', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const alert = {
      kind: ContractBillingAlertKind.InvoiceOverdue,
      eventType: 'invoice.overdue',
      orgId: 'any-org',
      invoiceId: 'in_any',
    };

    expect(() => alertContractBillingIssue(alert)).not.toThrow();
    expect(warn).toHaveBeenCalledWith('[contract-billing] alert', alert);

    warn.mockRestore();
  });
});
