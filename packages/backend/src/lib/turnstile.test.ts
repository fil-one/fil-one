import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

vi.mock('sst', () => sstResourceMock({ TurnstileSecretKey: { value: 'any-secret' } }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

import { verifyTurnstileToken } from './turnstile.ts';

const ORIGINAL_ENV = { ...process.env };

function answer(body: unknown, status = 200): void {
  mockFetch.mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

describe('verifyTurnstileToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.FILONE_STAGE = Stage.Production;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it('accepts a token Cloudflare passes for the expected form', async () => {
    answer({ success: true, action: 'any-form' });

    await expect(verifyTurnstileToken('any-token', 'any-form')).resolves.toStrictEqual({
      valid: true,
    });
  });

  it('sends the secret and the token to siteverify', async () => {
    answer({ success: true, action: 'any-form' });

    await verifyTurnstileToken('any-token', 'any-form');

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(Object.fromEntries(init!.body as URLSearchParams)).toStrictEqual({
      secret: 'any-secret',
      response: 'any-token',
    });
  });

  it('refuses a token Cloudflare refuses, with its reasons', async () => {
    answer({ success: false, 'error-codes': ['timeout-or-duplicate'] });

    await expect(verifyTurnstileToken('any-token', 'any-form')).resolves.toStrictEqual({
      valid: false,
      reason: 'rejected',
      errorCodes: ['timeout-or-duplicate'],
    });
  });

  it('refuses a token solved on another form', async () => {
    answer({ success: true, action: 'another-form' });

    await expect(verifyTurnstileToken('any-token', 'any-form')).resolves.toStrictEqual({
      valid: false,
      reason: 'rejected',
      errorCodes: ['action-mismatch'],
    });
  });

  it('accepts a testing-key answer, which carries no action, outside production', async () => {
    process.env.FILONE_STAGE = Stage.Staging;
    answer({ success: true, metadata: { result_with_testing_key: true } });

    await expect(verifyTurnstileToken('any-token', 'any-form')).resolves.toStrictEqual({
      valid: true,
    });
  });

  it('refuses a testing-key answer on production', async () => {
    answer({ success: true, metadata: { result_with_testing_key: true } });

    await expect(verifyTurnstileToken('any-token', 'any-form')).resolves.toStrictEqual({
      valid: false,
      reason: 'rejected',
      errorCodes: ['testing-key-in-production'],
    });
  });

  it.each([
    ['the request fails', () => mockFetch.mockRejectedValue(new Error('any network error'))],
    ['Cloudflare answers with a server error', () => answer({}, 500)],
    [
      'the answer is not JSON',
      () => mockFetch.mockResolvedValue(new Response('not json', { status: 200 })),
    ],
  ])('reports Cloudflare unavailable when %s', async (_case, arrange) => {
    arrange();

    await expect(verifyTurnstileToken('any-token', 'any-form')).resolves.toStrictEqual({
      valid: false,
      reason: 'unavailable',
    });
  });
});
