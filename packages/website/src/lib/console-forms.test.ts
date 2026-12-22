import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequest = vi.hoisted(() => vi.fn());
vi.mock('./api.js', () => ({ apiRequest }));

import { submitContactSalesForm, submitSupportForm } from './console-forms.js';

beforeEach(() => {
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({ status: 'received' });
});

describe('submitContactSalesForm', () => {
  it('posts what the person typed to the contact sales route', async () => {
    const fields = { name: 'Jane Doe', company: 'Acme', email: 'jane@acme.com', message: 'Hi' };

    await expect(submitContactSalesForm(fields)).resolves.toStrictEqual({ status: 'received' });

    expect(apiRequest).toHaveBeenCalledWith('/me/forms/contact-sales', {
      method: 'POST',
      body: JSON.stringify(fields),
    });
  });
});

describe('submitSupportForm', () => {
  it('posts the categories and message to the support route', async () => {
    await submitSupportForm({ categories: ['PRODUCT_ISSUE'], message: 'Broken' });

    expect(apiRequest).toHaveBeenCalledWith('/me/forms/support', {
      method: 'POST',
      body: JSON.stringify({ categories: ['PRODUCT_ISSUE'], message: 'Broken' }),
    });
  });

  it('passes on a failure for the page to show', async () => {
    apiRequest.mockRejectedValue(new Error('any failure'));

    await expect(
      submitSupportForm({ categories: ['BILLING_ISSUE'], message: 'x' }),
    ).rejects.toThrow('any failure');
  });
});
