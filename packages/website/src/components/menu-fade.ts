/**
 * How every menu panel enters and leaves: a fade, 200ms (DESIGN.md rule 11). It is
 * opacity only, so it needs no reduced-motion variant.
 *
 * For a Headless UI panel with its `transition` prop set, or a `Transition`: both
 * set the `data-closed` and `data-leave` attributes this reads. A panel that is
 * fading out takes no clicks, so a double click cannot run an action twice.
 */
export const MENU_FADE =
  'transition-opacity duration-200 ease-out data-closed:opacity-0 data-leave:pointer-events-none data-leave:ease-in';
