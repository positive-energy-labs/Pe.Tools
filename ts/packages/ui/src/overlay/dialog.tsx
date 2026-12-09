import type { ReactNode } from "react";

/** `t`, or the trigger of the outermost light-dismiss popover holding it, which showModal closes. */
const survivor = (t = document.activeElement as HTMLElement | null): HTMLElement | null => {
  const held = t?.closest("[popover]:not([popover=manual])");
  return held ? survivor(document.querySelector(`[commandfor="${held.id}"]`)) : t;
};

/**
 * Modal dialog, declared at pane or route level and opened from anywhere by
 * `commandfor={id} command="show-modal"`, or `getElementById(id)?.showModal()` for hotkeys. The
 * platform blocks the page, traps focus and closes on Escape; `dismiss` maps to `closedby`, whose
 * default for a modal is `closerequest`. Before opening, focus steps out of the popovers that
 * showModal closes onto their surviving trigger, so the platform returns focus there, never to
 * the body (F).
 */
export function Dialog(p: {
  id: string;
  heading: string;
  dismiss?: "any" | "closerequest" | "none";
  onClose?: (returnValue: string) => void;
  children: ReactNode;
}) {
  return (
    <dialog
      {...{ id: p.id, closedby: p.dismiss, "aria-label": p.heading }}
      ref={(d) => {
        // One-owner rule (COHESION 9), not a safety fix: Chrome 159 keeps a nested dialog working.
        if (import.meta.env.DEV && d?.parentElement?.closest("[popover]"))
          throw new Error(`Dialog #${p.id} renders inside a [popover]; declare it at pane level.`);
      }}
      className="m-auto text-ink bg-(--page) rounded-(--radius) shadow-(--shadow-modal) grid-cols-1 gap-gutter p-gutter max-w-128 overflow-x-hidden overscroll-contain open:grid backdrop:overscroll-contain"
      onBeforeToggle={(e) => e.newState === "open" && survivor()?.focus()}
      onClose={(e) => p.onClose?.(e.currentTarget.returnValue)}
    >
      <h1 className="text-title font-strong">{p.heading}</h1>
      {p.children}
    </dialog>
  );
}
