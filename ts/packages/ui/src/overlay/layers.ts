/**
 * The one overlay stack (#18). Two drawers put overlays in the top layer: the platform (this
 * family's light-dismiss popovers and modal dialogs) and `@ui-sdk`, whose tactile layers open as
 * manual popovers that `@pe/ui/tactile` marks `data-tactile-layer`. This module is the one owner
 * of what is open across both, in the order it opened, and of who takes Escape between them.
 */

/** Every open overlay, whichever drawer drew it. Floaters (`manual`) and hints never count. */
const OPEN =
  ":popover-open:not([popover=manual],[popover=hint]), dialog:modal, [data-tactile-layer]:popover-open";

/** True while any popover, modal or tactile layer is open, so the frame's Escape yields (#18). */
export const overlayOpen = () => !!document.querySelector(OPEN);

/** Open overlays in the order they reached the top layer (a re-show moves one to the top). */
let opened: Element[] = [];
const top = () => opened.findLast((el) => el.isConnected && el.matches(OPEN));
const tactile = (el: Element) => el.hasAttribute("data-tactile-layer");

/**
 * Escape closes the innermost overlay, whichever drawer drew it. `@ui-sdk` closes its own top
 * layer on any Escape, even with a platform popover or modal opened above it, so in that one case
 * this closes the platform overlay instead and keeps the press from the SDK. Every other case is
 * left alone: the SDK orders its own layers and the platform its own. A component that consumes
 * Escape calls `preventDefault()` and keeps it from both. It listens on the document's bubble
 * phase, registered before the SDK's (which binds with its first layer), so React handlers run
 * first and the SDK runs after.
 */
function escape(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
  const [above, below] = [
    top(),
    opened.some((el) => tactile(el) && el.isConnected && el.matches(OPEN)),
  ];
  if (!above || tactile(above) || !below) return;
  e.preventDefault();
  if (above instanceof HTMLDialogElement) return above.closedBy === "none" || above.requestClose();
  if (above instanceof HTMLElement) above.hidePopover();
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "toggle",
    (e) => {
      const el = e.target as Element;
      opened = opened.filter((o) => o !== el && o.isConnected);
      if ((e as ToggleEvent).newState === "open" && el.matches(OPEN)) opened.push(el);
    },
    true,
  );
  document.addEventListener("keydown", escape);
}
