/**
 * The one answer to "is this surface covered or hidden by the app itself": an open modal (a dialog
 * with its scrim) that `el` is not inside, or `el` sits in a folded, hidden or inert part of the
 * shell. It reads the app's own state, never pixels. Only ancestors count: a decorative marker may
 * hide itself from assistive tech. Limit: another program's window over the browser, or a non-modal
 * popover over the transcript, is not seen.
 */
export function obscuredByApp(el: HTMLElement): boolean {
  const modals = document.querySelectorAll<HTMLElement>(
    '[data-slot="dialog-overlay"], [aria-modal="true"]',
  );
  if ([...modals].some((modal) => !modal.contains(el))) return true;
  if (el.parentElement?.closest('[inert], [hidden], [aria-hidden="true"]')) return true;
  return el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false;
}
