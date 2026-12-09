import { useEffect, useRef, type ReactNode } from "react";

/**
 * Modal dialog, declared at pane or route level and opened from anywhere by
 * `commandfor={id} command="show-modal"`, or by `open` for hotkeys. The platform blocks the page,
 * traps focus, closes on Escape and returns focus; `dismiss` maps to `closedby`, whose
 * default for a modal is `closerequest`.
 */
export function Dialog(p: {
  id: string;
  title: string;
  open?: boolean;
  dismiss?: "any" | "closerequest" | "none";
  onClose?: (returnValue: string) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    // One-owner rule (COHESION 9), not a safety fix: Chrome 159 keeps a nested dialog working.
    if (import.meta.env.DEV && d.parentElement?.closest("[popover]"))
      throw new Error(`Dialog #${p.id} renders inside a [popover]; declare it at pane level.`);
    if (p.open && !d.open) d.showModal();
    if (p.open === false && d.open) d.close();
  }, [p.open, p.id]);
  return (
    <dialog
      {...{ ref, id: p.id, closedby: p.dismiss, "aria-label": p.title }}
      className="m-auto text-ink bg-(--page) rounded-(--radius) shadow-(--shadow-modal) grid-cols-1 gap-gutter p-gutter overflow-x-hidden overscroll-contain open:grid backdrop:overscroll-contain"
      onClose={(e) => p.onClose?.(e.currentTarget.returnValue)}
    >
      <h1 className="text-title font-strong">{p.title}</h1>
      {p.children}
    </dialog>
  );
}
