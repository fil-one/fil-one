import { describe, expect, it } from 'vitest';

import { getMeterTone } from './UsagePanel.js';

describe('getMeterTone', () => {
  it.each([
    [0, 100, 'brand'],
    [79, 100, 'brand'],
    [80, 100, 'amber'],
    [94, 100, 'amber'],
    [95, 100, 'red'],
    [0, 0, 'red'],
  ] as const)('colours %i of %i as %s', (used, cap, tone) => {
    expect(getMeterTone(used, cap)).toBe(tone);
  });
});
