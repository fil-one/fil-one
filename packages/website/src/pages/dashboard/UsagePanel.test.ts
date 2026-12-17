import { describe, expect, it } from 'vitest';

import { getMeterPercent, getMeterTone } from './UsagePanel.js';

describe('getMeterPercent', () => {
  it.each([
    [0, 100, 0],
    [333, 1000, 33],
    [150, 100, 150],
    [0, 0, 100],
  ] as const)('shows %i of %i as %i%', (used, cap, percent) => {
    expect(getMeterPercent(used, cap)).toBe(percent);
  });
});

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
