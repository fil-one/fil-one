import { afterEach, describe, it, expect } from 'vitest';

import { S3Region, type ObjectMetadataResponse } from '@filone/shared';

import {
  isRetentionActive,
  objectMetadataQueryOptions,
  removeObjectMetadata,
} from './object-metadata.js';
import { queryClient } from './query-client.js';

const NOW = Date.parse('2026-11-11T12:00:00Z');

describe('isRetentionActive', () => {
  it.each([
    ['holds the object until a date still to come', '2026-11-12T00:00:00Z', true],
    ['no longer holds it once the date has passed', '2026-05-02T00:00:00Z', false],
  ])('%s', (_case, retainUntilDate, active) => {
    expect(isRetentionActive({ mode: 'COMPLIANCE', retainUntilDate }, NOW)).toBe(active);
  });
});

describe('object metadata cache', () => {
  // The same bucket name and key, so only the region tells the two apart
  const sameObjectIn = (region: S3Region) => ({
    bucketName: 'any-bucket',
    region,
    objectKey: 'any-key',
  });
  const metadataKeyIn = (region: S3Region) =>
    objectMetadataQueryOptions(sameObjectIn(region)).queryKey;
  const METADATA: ObjectMetadataResponse = {
    key: 'any-key',
    sizeBytes: 1,
    lastModified: '2026-11-11T12:00:00Z',
    metadata: {},
  };

  afterEach(() => queryClient.clear());

  it("does not hand one region's details to the same bucket and key in another region", () => {
    queryClient.setQueryData(metadataKeyIn(S3Region.UsEast1), METADATA);

    expect(queryClient.getQueryData(metadataKeyIn(S3Region.EuWest1))).toBeUndefined();
  });

  it("keeps another region's details when removing an object's details", () => {
    queryClient.setQueryData(metadataKeyIn(S3Region.UsEast1), METADATA);
    queryClient.setQueryData(metadataKeyIn(S3Region.EuWest1), METADATA);

    removeObjectMetadata('any-bucket', S3Region.UsEast1, 'any-key');

    expect(queryClient.getQueryData(metadataKeyIn(S3Region.UsEast1))).toBeUndefined();
    expect(queryClient.getQueryData(metadataKeyIn(S3Region.EuWest1))).toStrictEqual(METADATA);
  });
});
