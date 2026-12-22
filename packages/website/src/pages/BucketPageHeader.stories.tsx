import type { Meta, StoryObj } from '@storybook/react-vite';

import { OrgRole, S3Region, type BucketDetails } from '@filone/shared';

import { BucketPageHeader } from './BucketPageHeader';

const bucket: BucketDetails = {
  bucketName: 'any-bucket',
  region: S3Region.EuWest1,
  isPublic: false,
};

const meta: Meta<typeof BucketPageHeader> = {
  title: 'Pages/BucketDetail/BucketPageHeader',
  component: BucketPageHeader,
  args: {
    bucketName: 'any-bucket',
    bucket,
    region: S3Region.EuWest1,
    bytesUsed: 588_390,
    objectCount: 14,
    totalObjectCount: 14,
    hasObjects: true,
    mayDelete: true,
    mayUpload: true,
    onEmptied: () => {},
    onUpload: () => {},
  },
};

export default meta;
type Story = StoryObj<typeof BucketPageHeader>;

/** Upload, and Empty bucket in the menu. */
export const WithObjects: Story = {};

/** The empty state carries the upload, and there is nothing to empty. */
export const EmptyBucket: Story = {
  args: { hasObjects: false },
};

/** A role that may neither upload nor delete gets no actions at all. */
export const ReadOnly: Story = {
  args: { mayDelete: false, mayUpload: false },
  parameters: { role: OrgRole.ReadOnly },
};

/** The metadata and analytics are still on their way. */
export const Loading: Story = {
  args: { bucket: null, bytesUsed: undefined, objectCount: undefined, totalObjectCount: undefined },
};

/** 63 characters, the longest S3 allows: the info button follows the last one. */
export const LongestName: Story = {
  args: {
    bucketName: 'any-bucket-with-the-longest-name-s3-allows-sixty-three-chars-ok',
  },
};
