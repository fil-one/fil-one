import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { CONTACT_FIELD_MAX_LENGTH } from '@filone/shared';

import { queryKeys } from '../../lib/query-client.js';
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
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ContactSalesDialog open onClose={() => {}} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return qc;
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

  it('sends no company when the organization has no name', async () => {
    getMe.mockResolvedValue({ name: 'Any Name', orgName: '' });
    renderDialog();
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Any Name'));

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(submitContactSalesForm).toHaveBeenCalledWith({
        name: 'Any Name',
        company: undefined,
        message: undefined,
      }),
    );
  });

  // The API reads the address from the session and refuses a body that has one
  it('sends no address for a login that has one', async () => {
    getMe.mockResolvedValue({ name: 'Any Name', orgName: 'any-org', email: 'any@example.com' });
    renderDialog();
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Any Name'));

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(submitContactSalesForm).toHaveBeenCalledWith({
        name: 'Any Name',
        company: 'any-org',
        message: undefined,
      }),
    );
    expect(submitContactSalesForm.mock.lastCall?.[0]).not.toHaveProperty('email');
  });

  it('can still be sent when the account fails to load', async () => {
    getMe.mockRejectedValue(new Error('any failure'));
    renderDialog();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Typed Name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(submitContactSalesForm).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Typed Name' }),
      ),
    );
  });

  it('keeps a typed name when the account loads after failing once', async () => {
    getMe.mockRejectedValueOnce(new Error('any failure'));
    const client = renderDialog();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Typed Name' } });

    getMe.mockResolvedValue({ name: 'Any Name', orgName: 'any-org' });
    await client.refetchQueries({ queryKey: queryKeys.me });

    // The empty company is filled in, so the account has arrived
    await waitFor(() => expect(screen.getByLabelText('Company')).toHaveValue('any-org'));
    expect(screen.getByLabelText('Name')).toHaveValue('Typed Name');
  });

  it.each(['Name', 'Company'])('stops %s at the longest value the API accepts', (label) => {
    getMe.mockReturnValue(new Promise(() => {}));
    renderDialog();

    expect(screen.getByLabelText(label)).toHaveAttribute(
      'maxlength',
      String(CONTACT_FIELD_MAX_LENGTH),
    );
  });
});
