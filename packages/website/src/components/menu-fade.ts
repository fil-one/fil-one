/**
 * How every menu panel enters and leaves: a fade, 200ms (DESIGN.md rule 11). It is
 * opacity only, so it needs no reduced-motion variant.
 *
 * For a Headless UI panel with its `transition` prop set, or a `Transition`: both
 * set the `data-closed` and `data-leave` attributes this reads. A panel that is
 * fading out ignores the mouse, so a double click cannot run an action twice.
 * That does not stop the keyboard: with a `Transition`, ignore a selection made
 * once the menu is closed. Headless UI's own menus move focus away on closing.
 */
export const MENU_FADE =
  'transition-opacity duration-200 ease-out data-closed:opacity-0 data-leave:pointer-events-none data-leave:ease-in';
