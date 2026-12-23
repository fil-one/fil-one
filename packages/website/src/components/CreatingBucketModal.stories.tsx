import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { Button } from './Button';
import { CreatingBucketModal } from './CreatingBucketModal';

const meta: Meta<typeof CreatingBucketModal> = {
  title: 'Components/CreatingBucketModal',
  component: CreatingBucketModal,
  args: { open: true, slow: false },
};

export default meta;
type Story = StoryObj<typeof CreatingBucketModal>;

export const Default: Story = {};

/** After four seconds the modal says the create is taking longer than usual. */
export const Slow: Story = { args: { slow: true } };

/** Opens and closes the modal, and reports when it has left the page. */
export const OpenAndClose: Story = {
  render: function OpenAndCloseStory(args) {
    const [open, setOpen] = useState(false);
    const [closedAt, setClosedAt] = useState<string | null>(null);
    return (
      <div className="flex flex-col items-start gap-3 p-6">
        <Button
          variant="primary"
          onClick={() => {
            setClosedAt(null);
            setOpen(true);
            setTimeout(() => setOpen(false), 2_000);
          }}
        >
          Open for 2 seconds
        </Button>
        <p className="text-xs text-zinc-500" data-testid="closed-at">
          {closedAt ? `Closed at ${closedAt}` : 'Not closed yet'}
        </p>
        <CreatingBucketModal
          {...args}
          open={open}
          onClosed={() => setClosedAt(new Date().toISOString().slice(11, 23))}
        />
      </div>
    );
  },
};
