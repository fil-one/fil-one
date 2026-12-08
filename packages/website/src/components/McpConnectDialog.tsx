import { MCP_CONNECT_INTRO, McpConnectSteps } from '../pages/McpConnectSection.js';
import { Button } from './Button';
import { Modal, ModalBody, ModalFooter, ModalHeader } from './Modal';

type McpConnectDialogProps = {
  open: boolean;
  onClose: () => void;
};

/**
 * How to connect an AI agent over MCP, opened from the sidebar footer. A dialog
 * rather than a page: the steps are the same for everyone and are followed
 * once, so they don't earn a place among the pages people return to.
 */
export function McpConnectDialog({ open, onClose }: McpConnectDialogProps) {
  return (
    <Modal open={open} onClose={onClose} size="lg" testId="mcp-connect-dialog">
      <ModalHeader onClose={onClose} description={MCP_CONNECT_INTRO}>
        Connect an AI agent
      </ModalHeader>
      <ModalBody>
        <McpConnectSteps />
      </ModalBody>
      {/* Done also carries the dialog's bottom spacing: the body's own is a
          footer's lead-in. */}
      <ModalFooter>
        <Button variant="primary" size="md" onClick={onClose}>
          Done
        </Button>
      </ModalFooter>
    </Modal>
  );
}
