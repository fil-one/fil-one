import { useState } from 'react';

import type { Meta, StoryObj } from '@storybook/react-vite';

import { Button } from './Button';
import { McpConnectDialog } from './McpConnectDialog';

const meta: Meta<typeof McpConnectDialog> = {
  title: 'Components/McpConnectDialog',
  component: McpConnectDialog,
};

export default meta;
type Story = StoryObj<typeof McpConnectDialog>;

export const Default: Story = {
  render: () => {
    const [open, setOpen] = useState(true);
    return (
      <>
        {!open && (
          <Button variant="primary" onClick={() => setOpen(true)}>
            Connect an agent
          </Button>
        )}
        <McpConnectDialog open={open} onClose={() => setOpen(false)} />
      </>
    );
  },
};
