const OPEN =
  ":popover-open:not([popover=manual],[popover=hint]), dialog:modal, [data-tactile-layer]:popover-open";

export const overlayOpen = () => !!document.querySelector(OPEN);

let opened: Element[] = [];
const top = () => opened.findLast((el) => el.isConnected && el.matches(OPEN));
const tactile = (el: Element) => el.hasAttribute("data-tactile-layer");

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
