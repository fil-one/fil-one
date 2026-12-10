import type { Meta, StoryObj } from '@storybook/react-vite';
import { DownloadSimpleIcon, LinkIcon, TrashIcon } from '@phosphor-icons/react/dist/ssr';

import { Button } from './Button';
import {
  Drawer,
  DrawerBody,
  DrawerFact,
  DrawerFacts,
  DrawerFooter,
  DrawerHeader,
  DrawerSection,
} from './Drawer';
import { IconButton } from './IconButton';

const meta: Meta<typeof Drawer> = {
  title: 'Components/Drawer',
  component: Drawer,
  args: { testId: 'any-drawer', onClose: () => {} },
  parameters: { fullBleed: true },
};

export default meta;
type Story = StoryObj<typeof Drawer>;

/** Facts in bands, with no actions: a read-only drawer, as Bucket details is. */
export const FactsOnly: Story = {
  render: (args) => (
    <Drawer {...args}>
      <DrawerHeader title="any-thing" subtitle="Details" />
      <DrawerBody bands>
        <DrawerFacts>
          <DrawerFact label="Region">eu-west-1</DrawerFact>
          <DrawerFact label="Storage used">574.6 KB</DrawerFact>
        </DrawerFacts>
        <DrawerSection title="A group" testId="any-group">
          <DrawerFacts>
            <DrawerFact label="Any setting" help="What the setting does, spelled out.">
              Disabled
            </DrawerFact>
          </DrawerFacts>
        </DrawerSection>
      </DrawerBody>
    </Drawer>
  ),
};

/**
 * With actions in the footer, laid out as every drawer's are: icon-only at the
 * start with Delete first, labelled at the end with the main one last.
 */
export const WithActions: Story = {
  args: { width: 'lg' },
  render: (args) => (
    <Drawer {...args}>
      <DrawerHeader
        title="any-file.png"
        subtitle={<span className="font-mono">any/folder/</span>}
      />
      <DrawerBody>
        <DrawerFacts>
          <DrawerFact label="Size">2 MB</DrawerFact>
        </DrawerFacts>
      </DrawerBody>
      <DrawerFooter
        start={
          <>
            <IconButton
              icon={TrashIcon}
              aria-label="Delete"
              tooltip="Delete"
              className="hover:bg-red-50 hover:text-red-600 focus-visible:brand-outline"
            />
            <IconButton
              icon={LinkIcon}
              aria-label="Copy link"
              tooltip="Copy link"
              className="focus-visible:brand-outline"
            />
          </>
        }
        end={
          <Button variant="primary" size="sm" icon={DownloadSimpleIcon}>
            Download
          </Button>
        }
      />
    </Drawer>
  ),
};
