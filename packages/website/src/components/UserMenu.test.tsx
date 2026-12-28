import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

import { UserMenu } from './UserMenu';

// `BaseLink` renders through `@tanstack/react-router`'s `Link`, which throws
// outside a mounted router; these cases are about the menu's own contents,
// not routing, so a plain anchor stands in — same stand-in `SidebarNav.test.tsx`
// uses for the same reason.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const logout = vi.fn();
vi.mock('../lib/api.js', () => ({ logout: (...args: unknown[]) => logout(...args) }));

function renderMenu(overrides: { collapsed?: boolean } = {}) {
  return render(
    <UserMenu
      src={undefined}
      initial="A"
      displayName="Ada Lovelace"
      collapsed={false}
      testId="user-menu-button"
      {...overrides}
    />,
  );
}

describe('UserMenu', () => {
  it('is closed until the trigger is clicked', () => {
    renderMenu();

    expect(screen.queryByText('Settings')).not.toBeInTheDocument();
  });

  it('names the trigger after the signed-in person', () => {
    renderMenu();

    expect(screen.getByTestId('user-menu-button')).toHaveAccessibleName(
      'User menu for Ada Lovelace',
    );
  });

  it('shows the display name when not collapsed', () => {
    renderMenu();

    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
  });

  it('opens the menu on click and lists its actions', () => {
    renderMenu();

    fireEvent.click(screen.getByTestId('user-menu-button'));

    // Documentation and Support are rows in the sidebar footer instead.
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toStrictEqual([
      'Settings',
      'Log out',
    ]);
  });

  it('logs out when Log out is clicked', () => {
    renderMenu();

    fireEvent.click(screen.getByTestId('user-menu-button'));
    fireEvent.click(screen.getByText('Log out'));

    expect(logout).toHaveBeenCalledTimes(1);
  });
});

describe('UserMenu in the top bar', () => {
  it('heads the open menu with the name and org its avatar button has no room for', () => {
    render(
      <UserMenu
        variant="topBar"
        src={undefined}
        initial="A"
        displayName="Any Person"
        orgName="Any Org"
      />,
    );
    const button = screen.getByRole('button', { name: 'User menu for Any Person' });
    expect(button).not.toHaveTextContent('Any Person');

    fireEvent.click(button);

    expect(screen.getByRole('menu')).toHaveTextContent(/^Any PersonAny OrgSettingsLog out$/);
  });
});
