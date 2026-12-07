import { describe, expect, it } from 'vitest';

import { S3Region } from '@filone/shared';

import { getRegionShortLabel } from './ConnectCard.js';

describe('getRegionShortLabel', () => {
  it.each([
    [S3Region.EuWest1, 'France'],
    [S3Region.EuCentral3, 'Amsterdam'],
    [S3Region.UsEast1, 'Michigan'],
  ])('shortens %s to the place in its label', (region, short) => {
    expect(getRegionShortLabel(region)).toBe(short);
  });
});
