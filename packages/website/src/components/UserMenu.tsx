import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react';
import { clsx } from 'clsx';
import { CaretUpDownIcon, GearIcon, SignOutIcon } from '@phosphor-icons/react/dist/ssr';

import { logout } from '../lib/api.js';
import { BaseLink } from './BaseLink.js';
import { MENU_FADE } from './menu-fade.js';
import { UserAvatar } from './UserAvatar.js';

const ITEM =
  'flex w-full items-center rounded-md px-3 text-left text-zinc-600 transition-colors data-focus:bg-control-hover data-focus:text-zinc-900';

/** The top bar is phone only, so its rows are sized for a finger. */
const ITEM_SIZES = {
  sidebar: { row: 'gap-2 py-1.5 text-xs', icon: 13 },
  topBar: { row: 'gap-3 py-2.5 text-sm', icon: 18 },
};

type UserMenuProps = {
  src: string | undefined;
  initial: string;
  displayName: string;
} & (
  | { variant?: 'sidebar'; collapsed: boolean; testId?: string }
  | { variant: 'topBar'; orgName: string | undefined }
);

/**
 * The account identity control, separate from `OrgSwitcherMenu`: this one is
 * about the signed-in person, not the org they're viewing, so it sits in the
 * footer rather than at the top — smaller, and one level down in visual
 * weight from the org switcher, matching the Vercel/Resend references.
 *
 * Holds only what is about the account: Settings and Log out. Documentation
 * and Support are rows in the sidebar footer above it, in view without
 * opening a menu.
 *
 * In the sidebar it opens upward, since it is the last thing in the footer. In
 * the phone's top bar the button is the avatar alone and the panel opens below
 * it, headed by the name and org the button has no room for.
 */
export function UserMenu(props: UserMenuProps) {
  const { src, initial, displayName } = props;
  const isTopBar = props.variant === 'topBar';
  const size = ITEM_SIZES[isTopBar ? 'topBar' : 'sidebar'];
  const itemClassName = clsx(ITEM, size.row);

  return (
    <Menu as="div" className="relative">
      {props.variant === 'topBar' ? (
        <MenuButton
          id="mobile-user-menu-button"
          aria-label={`User menu for ${displayName}`}
          className="flex h-11 w-11 items-center justify-center rounded-lg transition-colors duration-150 hover:bg-control-hover focus-visible:brand-outline data-open:bg-control-hover"
        >
          <UserAvatar src={src} initial={initial} />
        </MenuButton>
      ) : (
        <MenuButton
          data-testid={props.testId}
          aria-label={`User menu for ${displayName}`}
          className={[
            'flex items-center rounded-lg py-1.5 text-zinc-500 transition-colors duration-150 hover:bg-control-hover focus-visible:brand-outline data-open:bg-control-hover',
            props.collapsed ? 'w-full justify-center' : 'w-full gap-2.5 px-2',
          ].join(' ')}
        >
          {/* `text-meta` is the console's smallest supported step, for two
            initials in a 20px circle. `text-zinc-800` is re-asserted so the
            size override cannot drop the base colour. */}
          <UserAvatar src={src} initial={initial} className="h-5 w-5 text-meta text-zinc-800" />
          {!props.collapsed && (
            <>
              <span className="min-w-0 flex-1 truncate text-left text-xs leading-tight">
                {displayName}
              </span>
              {/* The button carries no other chrome; the chevron is what says it
                opens a menu rather than navigating. Up-down because the menu
                opens upward from the footer. */}
              <CaretUpDownIcon size={14} className="flex-shrink-0 text-zinc-400" />
            </>
          )}
        </MenuButton>
      )}
      {/* No outline on the panel: it holds focus while the arrow keys move
          between items, so the highlighted item shows a keyboard user where
          they are. */}
      <MenuItems
        anchor={isTopBar ? 'bottom start' : 'top start'}
        transition
        className={`z-50 ${isTopBar ? 'mt-1' : 'mb-1'} w-52 rounded-lg border border-line bg-surface p-1 shadow-md outline-none ${MENU_FADE}`}
      >
        {props.variant === 'topBar' && (
          <>
            <div className="px-3 py-2">
              <p className="truncate text-sm font-medium text-zinc-900">{displayName}</p>
              {props.orgName && <p className="truncate text-xs text-zinc-500">{props.orgName}</p>}
            </div>
            <div className="my-1 border-t border-line-subtle" />
          </>
        )}
        <MenuItem as={BaseLink} href="/settings" className={itemClassName}>
          <GearIcon size={size.icon} className="flex-shrink-0 text-zinc-400" />
          Settings
        </MenuItem>
        <div className="my-1 border-t border-line-subtle" />
        {/* The MenuItem is the button: wrapping one, it replaces the child's id with its own. */}
        <MenuItem
          as="button"
          type="button"
          id="user-menu-logout-button"
          onClick={logout}
          className={itemClassName}
        >
          <SignOutIcon size={size.icon} className="flex-shrink-0 text-zinc-400" />
          Log out
        </MenuItem>
      </MenuItems>
    </Menu>
  );
}
