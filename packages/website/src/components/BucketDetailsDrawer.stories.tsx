import type { Meta, StoryObj } from '@storybook/react-vite';

import { S3Region, type BucketDetails } from '@filone/shared';

import { BucketDetailsDrawer } from './BucketDetailsDrawer';

const baseBucket: BucketDetails = {
  bucketName: 'any-bucket',
  region: S3Region.EuWest1,
  isPublic: false,
};

const meta: Meta<typeof BucketDetailsDrawer> = {
  title: 'Components/BucketDetailsDrawer',
  component: BucketDetailsDrawer,
  args: {
    bucket: baseBucket,
    region: S3Region.EuWest1,
    bytesUsed: 588_390,
    objectCount: 1204,
    createdAt: '2026-03-27T12:00:00Z',
    onClose: () => {},
  },
  parameters: { fullBleed: true },
};

export default meta;
type Story = StoryObj<typeof BucketDetailsDrawer>;

/** The default: a bucket created with none of the three settings. */
export const NothingEnabled: Story = {};

export const VersioningEnabled: Story = {
  args: { bucket: { ...baseBucket, versioning: true } },
};

export const ObjectLockWithoutRetention: Story = {
  args: { bucket: { ...baseBucket, versioning: true, objectLockEnabled: true } },
};

export const ComplianceRetention: Story = {
  args: {
    bucket: {
      ...baseBucket,
      versioning: true,
      objectLockEnabled: true,
      defaultRetention: 'compliance',
      retentionDuration: 7,
      retentionDurationType: 'y',
    },
  },
};

/** The counts are still loading, or failed to load. */
export const UsageNotAvailable: Story = {
  args: { bytesUsed: undefined, objectCount: undefined },
};

/** The bucket list is still loading, or its region did not answer. */
export const CreationDateUnknown: Story = {
  args: { createdAt: undefined },
};

/** The longest name S3 allows, 63 characters with no spaces to break at. */
export const LongestName: Story = {
  args: {
    bucket: {
      ...baseBucket,
      bucketName: 'any-bucket-with-the-longest-name-s3-allows-sixty-three-chars-ok',
    },
  },
};
