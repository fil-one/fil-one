import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { ToastProvider } from '../Toast/ToastProvider.js';

const getMe = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api.js')>()),
  getMe,
}));

const submitContactSalesForm = vi.hoisted(() => vi.fn());
vi.mock('../../lib/console-forms.js', () => ({ submitContactSalesForm }));

import { ContactSalesDialog } from './ContactSalesDialog.js';

function renderDialog() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ContactSalesDialog open onClose={() => {}} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('ContactSalesDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    submitContactSalesForm.mockResolvedValue({ status: 'received' });
  });

  it('holds Send message until the account has loaded', () => {
    getMe.mockReturnValue(new Promise(() => {}));
    renderDialog();

    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it('sends no company and no address when there are none to send', async () => {
    // An org with no name, on a login with no address
    getMe.mockResolvedValue({ name: 'Any Name', orgName: '', email: '' });
    renderDialog();
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Any Name'));

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(submitContactSalesForm).toHaveBeenCalledWith({
        name: 'Any Name',
        company: undefined,
        email: undefined,
        message: undefined,
      }),
    );
  });
});
