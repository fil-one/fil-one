import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Transition } from '@headlessui/react';
import {
  GearIcon,
  ListIcon,
  XIcon,
  SignOutIcon,
  SidebarSimpleIcon,
} from '@phosphor-icons/react/dist/ssr';
import { useQuery } from '@tanstack/react-query';
import { SubscriptionStatus } from '@filone/shared';
import { BaseLink } from './BaseLink.js';
import { SidebarNav } from './SidebarNav';
import { Banner } from './Banner';
import { UserAvatar } from './UserAvatar';
import { onSwitchingOrgChange } from '../lib/active-org.js';
import { OrgSwitcherMenu } from './OrgSwitcherMenu';
import { IconButton } from './IconButton';
import { ReportBugButton } from './ReportBugButton';
import { StatusIndicator } from './StatusIndicator';
import { MENU_FADE } from './menu-fade.js';
import { getUsage, getBilling, getMe, logout } from '../lib/api';
import { monogramFromName } from '../lib/monogram.js';
import { queryKeys, USAGE_STALE_TIME } from '../lib/query-client.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { daysUntil, pluralizeDays } from '../lib/time.js';

function MobileUserMenu() {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { data: me } = useQuery({ queryKey: queryKeys.me, queryFn: () => getMe() });

  const displayName = me?.name || me?.email || 'User';
  const initial = monogramFromName(displayName);

  useEffect(() => {
    if (!open) return;
    function handleMouseDown(e: MouseEvent) {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [open]);

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        id="mobile-user-menu-button"
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={`User menu for ${displayName}`}
        aria-expanded={open}
        aria-haspopup="menu"
        className="flex h-11 w-11 items-center justify-center rounded-lg transition-colors duration-150 hover:bg-zinc-100 focus-visible:brand-outline"
      >
        <UserAvatar src={me?.picture} initial={initial} />
      </button>
      <Transition
        as="div"
        show={open}
        ref={menuRef}
        role="menu"
        className={`absolute left-0 top-12 z-50 w-52 rounded-lg border border-zinc-200 bg-white p-1 shadow-md ${MENU_FADE}`}
      >
        <div className="px-3 py-2">
          <p className="truncate text-sm font-medium text-zinc-900">{displayName}</p>
          {me?.orgName && <p className="truncate text-xs text-zinc-500">{me.orgName}</p>}
        </div>
        <div className="my-1 border-t border-zinc-100" />
        <BaseLink
          href="/settings"
          role="menuitem"
          onClick={() => setOpen(false)}
          className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-sm text-zinc-600 transition-colors duration-150 hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none"
        >
          <GearIcon size={18} className="flex-shrink-0 text-zinc-400" />
          Settings
        </BaseLink>
        <button
          type="button"
          role="menuitem"
          id="mobile-user-menu-logout-button"
          onClick={logout}
          className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-sm text-zinc-600 transition-colors duration-150 hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none"
        >
          <SignOutIcon size={18} className="flex-shrink-0 text-zinc-400" />
          Log out
        </button>
      </Transition>
    </div>
  );
}

/**
 * What the org's account state means for the caller in front of it.
 *
 * Why a tenant is write-locked is a billing fact, and `billing.view` is what
 * says whether the console may know it. Without that permission the old copy
 * guessed: a Member on a past-due account was told the storage limit was
 * exceeded — a specific, wrong reason — and pointed at a page that would 403.
 * The lock itself is real and worth saying; the cause and the CTA are not.
 */
function TenantBanners({
  tenantStatus,
  mayReadBilling,
  isGracePeriod,
  graceDays,
}: {
  tenantStatus: string | undefined;
  mayReadBilling: boolean;
  isGracePeriod: boolean;
  graceDays: number | null;
}) {
  if (tenantStatus === 'write-locked') {
    if (!mayReadBilling) {
      return (
        <Banner variant="warning">
          Uploads are disabled for this organization. Contact an organization owner.
        </Banner>
      );
    }
    return (
      <Banner variant="warning" action={{ label: 'Upgrade', href: '/billing' }}>
        {isGracePeriod
          ? gracePeriodMessage(graceDays)
          : 'Storage limit exceeded. Uploads are disabled. Delete files or upgrade to resume.'}
      </Banner>
    );
  }

  if (tenantStatus === 'disabled') {
    if (!mayReadBilling) {
      return (
        <Banner variant="error">
          This organization&rsquo;s account is disabled. Contact an organization owner.
        </Banner>
      );
    }
    return (
      <Banner variant="error" action={{ label: 'Manage account', href: '/billing' }}>
        Account disabled. Visit billing to restore access.
      </Banner>
    );
  }

  return null;
}

type AppShellProps = {
  children: React.ReactNode;
};

// Grace-period banner copy. `daysUntil` compares calendar days and clamps to
// >= 0, so 0 means the account is disabled later today; null means we have no
// deadline to count down to. Only upgrading preserves access, so the copy never
// implies that downloading data does.
export function gracePeriodMessage(graceDays: number | null): string {
  if (graceDays === null) {
    return "Your free trial has expired. Upgrade to keep access, or download your data before it's removed.";
  }
  if (graceDays === 0) {
    return "Your free trial has expired, and your account will be disabled later today. Upgrade to keep access or download your data before it's removed.";
  }
  return `Your free trial has expired. ${pluralizeDays(graceDays)} left to upgrade or download your data.`;
}

export function AppShell({ children }: AppShellProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const hamburgerButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerId = useId();

  const mayReadBilling = useHasPermission('billing.view');

  const { data: usage } = useQuery({
    queryKey: queryKeys.usage,
    queryFn: getUsage,
    staleTime: USAGE_STALE_TIME,
  });
  const { data: billing } = useQuery({
    queryKey: queryKeys.billing,
    queryFn: getBilling,
    enabled: mayReadBilling,
  });

  const tenantStatus = usage?.tenantStatus;
  const isGracePeriod = billing?.subscription.status === SubscriptionStatus.GracePeriod;
  const graceDays = billing?.subscription.gracePeriodEndsAt
    ? daysUntil(billing.subscription.gracePeriodEndsAt)
    : null;

  const closeDrawer = useCallback(() => {
    setMobileOpen(false);
    hamburgerButtonRef.current?.focus();
  }, []);

  // A switch (or a new org, which switches into itself) moves the page into
  // another org, and the drawer belongs to the one left behind. Route params
  // changing does not remount the shell, so it closes here.
  useEffect(() => onSwitchingOrgChange((switching) => switching && setMobileOpen(false)), []);

  // Move focus to close button when drawer opens
  useEffect(() => {
    if (mobileOpen) closeButtonRef.current?.focus();
  }, [mobileOpen]);

  // Lock body scroll when drawer is open; compensate for scrollbar width to prevent layout shift
  useEffect(() => {
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = mobileOpen ? 'hidden' : '';
    document.body.style.paddingRight = mobileOpen ? `${scrollbarWidth}px` : '';
    return () => {
      document.body.style.overflow = '';
      document.body.style.paddingRight = '';
    };
  }, [mobileOpen]);

  // Close on Escape; trap Tab focus within the drawer while open
  useEffect(() => {
    if (!mobileOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      const drawer = drawerRef.current;
      if (!drawer) return;
      if (e.key === 'Escape' && isUnclaimedEscapeInDrawer(e, drawer)) closeDrawer();
      if (e.key === 'Tab') trapTabFocus(e, drawer);
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen, closeDrawer]);

  return (
    // The console's own default background: zinc-50 everywhere, so anything
    // not explicitly given a different color (the sidebar and the frame
    // around the content window, both bg-white below) reads as the same
    // soft grey as the content window itself, whatever gets revealed by a
    // short page, a resize, or a scroll bounce overshooting its bounds.
    <div className="flex h-screen flex-col overflow-hidden bg-zinc-50">
      <TenantBanners
        tenantStatus={tenantStatus}
        mayReadBilling={mayReadBilling}
        isGracePeriod={isGracePeriod}
        graceDays={graceDays}
      />
      <div className="flex flex-1 overflow-hidden bg-white">
        {/* Desktop sidebar — unchanged */}
        <div
          className={`hidden flex-shrink-0 transition-all duration-200 lg:block ${collapsed ? 'w-20' : 'w-60'}`}
        >
          <SidebarNav collapsed={collapsed} showTestIds={true} />
        </div>

        {/* Mobile drawer backdrop */}
        <div
          data-testid="drawer-backdrop"
          aria-hidden="true"
          onClick={closeDrawer}
          className={`fixed inset-0 z-30 bg-black/40 transition-opacity duration-200 motion-reduce:duration-0 lg:hidden ${
            mobileOpen ? 'opacity-100 ease-out' : 'pointer-events-none opacity-0 ease-in'
          }`}
        />

        {/* Mobile drawer */}
        <div
          ref={drawerRef}
          id={drawerId}
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          className={`fixed inset-y-0 right-0 z-40 flex w-72 flex-col bg-white shadow-xl transition-transform duration-200 motion-reduce:duration-0 lg:hidden ${
            mobileOpen ? 'translate-x-0 ease-out' : 'translate-x-full ease-in'
          }`}
          // Hide from assistive technology when closed
          inert={!mobileOpen || undefined}
        >
          {/* Drawer header: the org menu, the same control the desktop sidebar
              pins at its top, then close. Without it the drawer offered no way
              to switch, create, or manage an organization. */}
          <div className="flex h-14 flex-shrink-0 items-center gap-2 border-b border-zinc-200 px-3">
            <div className="min-w-0 flex-1">
              <OrgSwitcherMenu
                collapsed={false}
                testId="mobile-org-switcher-button"
                onNavigate={() => setMobileOpen(false)}
              />
            </div>
            <button
              ref={closeButtonRef}
              id="mobile-nav-close-button"
              type="button"
              onClick={closeDrawer}
              aria-label="Close"
              className="-mr-1 flex h-11 w-11 items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-600 focus-visible:brand-outline"
            >
              <XIcon size={20} />
            </button>
          </div>

          {/* Nav — scrollable, no user profile inside the drawer */}
          <div className="flex-1 overflow-y-auto">
            <SidebarNav
              collapsed={false}
              onClose={closeDrawer}
              showUserProfile={false}
              showTestIds={false}
            />
          </div>
        </div>

        {/* On desktop the content sits in an inset "window": a rounded, bordered,
            softly shadowed panel floating on the white canvas, with the sidebar
            outside it (Linear's layout). The `lg:` insets and card chrome are
            desktop-only; on mobile the content stays edge to edge. The panel is
            the scroll container, so its rounded corners clip the content. It stays
            a block, not a flex column: pages centre themselves with `mx-auto
            max-w-*`, and as flex items they would shrink to their content.
            `main` itself stays transparent: on mobile it sits directly on the
            grey root with nothing to override, and on desktop its `lg:`
            padding sits inside the white frame above, so either way it already
            shows the right color without needing its own. */}
        <main className="flex flex-1 flex-col overflow-hidden lg:px-2 lg:pt-2">
          {/* `overscroll-contain`: a fast fling can overshoot the panel's own
              scroll bounds and chain onto the document's scroll, which
              briefly reveals `<body>`'s background (unset, so browser-default
              white) instead of anything this app styles. Containing the
              overscroll here keeps the bounce inside the panel, where its own
              background already matches. */}
          <div className="flex-1 overflow-auto overscroll-contain bg-zinc-50 lg:rounded-xl lg:border lg:border-zinc-200 lg:shadow-xs">
            {/* Mobile top bar */}
            <div className="sticky top-0 z-20 flex h-14 flex-shrink-0 items-center justify-between border-b border-zinc-200 bg-white px-3 lg:hidden">
              <MobileUserMenu />
              <button
                ref={hamburgerButtonRef}
                id="mobile-nav-toggle-button"
                type="button"
                onClick={() => setMobileOpen(true)}
                aria-label="Open navigation menu"
                aria-expanded={mobileOpen}
                aria-controls={drawerId}
                className="-mr-1 flex h-11 w-11 items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150 hover:bg-zinc-100 focus-visible:brand-outline"
              >
                <ListIcon size={20} />
              </button>
            </div>

            {children}
            <div className="h-10 shrink-0" aria-hidden="true" />
          </div>

          {/* Utility bar under the content window (desktop only): quiet controls
              that belong to the app rather than the page. The sidebar collapse
              toggle sits at the left since it acts on the sidebar beside it;
              bug report and system status stay grouped at the right the way
              Linear places them. h-12 (not h-10) matches the sidebar footer's
              total height (p-2 around a py-1.5 button = 48px) so both bars,
              bottom-anchored side by side, land on the same vertical center. */}
          <div className="hidden h-12 flex-shrink-0 items-center justify-between gap-1 px-1 lg:flex">
            <IconButton
              icon={SidebarSimpleIcon}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              tooltip={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              tooltipSide="right"
              onClick={() => setCollapsed((c) => !c)}
              className="flex size-7 items-center justify-center rounded-md p-0 text-zinc-400 hover:text-zinc-600"
            />
            <div className="flex items-center gap-1">
              <ReportBugButton variant="icon" />
              <StatusIndicator variant="pill" />
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

// A menu or dialog opened from inside the drawer handles its own Escape; the
// drawer only closes when nothing above it claimed the key. A dialog is
// portalled out of the drawer and handles the key on `window`, after this
// listener has already seen it, so the key coming from outside the drawer is
// what says something above it has focus.
function isUnclaimedEscapeInDrawer(e: KeyboardEvent, drawer: HTMLElement): boolean {
  return !e.defaultPrevented && e.target instanceof Node && drawer.contains(e.target);
}

// Wrap Tab and Shift+Tab around the drawer's first and last focusable elements.
function trapTabFocus(e: KeyboardEvent, drawer: HTMLElement) {
  const focusable = drawer.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])',
  );
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}
