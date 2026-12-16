import { describe, expect, it } from 'vitest';

import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';

describe('collectStripePages', () => {
  it('rejects an empty continuation page even when it says nothing follows', async () => {
    const pages = [
      { data: [{ id: 'in_1' }], has_more: true },
      { data: [], has_more: false },
    ];
    let call = 0;

    await expect(
      collectStripePages(async () => {
        const page = pages[call];
        call += 1;
        if (!page) throw new Error('no page');
        return page;
      }),
    ).rejects.toBeInstanceOf(UnreadableStripePage);
  });

  it('returns an empty terminal page', async () => {
    const pages = [{ data: [], has_more: false }];

    await expect(collectStripePages(async () => pages[0]!)).resolves.toStrictEqual([]);
  });

  it('rejects a repeated cursor on the terminal page', async () => {
    const pages = [
      { data: [{ id: 'in_1' }], has_more: true },
      { data: [{ id: 'in_1' }], has_more: false },
    ];
    let call = 0;

    await expect(
      collectStripePages(async () => {
        const page = pages[call];
        call += 1;
        if (!page) throw new Error('no page');
        return page;
      }),
    ).rejects.toBeInstanceOf(UnreadableStripePage);
  });

  it('rejects a whitespace-only continuation id', async () => {
    await expect(
      collectStripePages(async () => ({ data: [{ id: '   ' }], has_more: true })),
    ).rejects.toBeInstanceOf(UnreadableStripePage);
  });

  it('keeps a terminal page whose cursor was not seen', async () => {
    const pages = [
      { data: [{ id: 'si_1' }], has_more: true },
      { data: [{ id: 'si_2' }], has_more: false },
    ];
    let call = 0;

    await expect(
      collectStripePages(async () => {
        const page = pages[call];
        call += 1;
        if (!page) throw new Error('no page');
        return page;
      }),
    ).resolves.toStrictEqual([{ id: 'si_1' }, { id: 'si_2' }]);
  });
});
