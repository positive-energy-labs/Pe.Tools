import {
  createContext,
  use,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { Button } from "./button";

type ClosedBy = "any" | "closerequest" | "none";
const DialogCtx = createContext<{
  open: boolean;
  setOpen: (v: boolean) => void;
  closedBy: ClosedBy;
  titleId: string;
  hasTitle: boolean;
  setHasTitle: (v: boolean) => void;
} | null>(null);

const supportsExit = () =>
  typeof CSS !== "undefined" &&
  Boolean(
    CSS.supports?.("overlay", "auto") && CSS.supports?.("transition-behavior", "allow-discrete"),
  );

async function closeDialog(el: HTMLDialogElement) {
  if (!el.open) return;
  if (!supportsExit()) {
    el.setAttribute("data-closing", "");
    const anims = el.getAnimations?.({ subtree: true }) ?? [];
    if (anims.length)
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 300)),
      ]);
    if (!el.hasAttribute("data-closing")) return;
    el.removeAttribute("data-closing");
  }
  if (el.open) el.close();
}

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  closedBy?: ClosedBy;
  disablePointerDismissal?: boolean;
  children: ReactNode;
}

export function Dialog({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  closedBy,
  disablePointerDismissal,
  children,
}: DialogProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const [hasTitle, setHasTitle] = useState(false);
  const titleId = useId();
  const open = controlled ?? uncontrolled;
  const setOpen = (next: boolean) => {
    if (controlled === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };
  return (
    <DialogCtx
      value={{
        open,
        setOpen,
        closedBy: closedBy ?? (disablePointerDismissal ? "closerequest" : "any"),
        titleId,
        hasTitle,
        setHasTitle,
      }}
    >
      {children}
    </DialogCtx>
  );
}

export interface DialogContentProps extends Omit<ComponentProps<"dialog">, "className" | "open"> {
  showCloseButton?: boolean;
  pad?: "normal" | "none";
}

export function DialogContent({
  showCloseButton = true,
  pad = "normal",
  children,
  ref,
  onCancel,
  onClose,
  ...props
}: DialogContentProps) {
  const ctx = use(DialogCtx);
  const elRef = useRef<HTMLDialogElement | null>(null);
  const outDown = useRef(false);
  const open = ctx?.open ?? false;
  const closedBy = ctx?.closedBy ?? "any";

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    if (open) {
      el.removeAttribute("data-closing");
      if (!el.open) el.showModal?.();
    } else if (el.open) void closeDialog(el);
  }, [open]);

  useEffect(() => {
    const el = elRef.current;
    if (
      !el ||
      closedBy !== "any" ||
      (typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype)
    )
      return;
    const out = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const down = (e: PointerEvent) => {
      outDown.current = e.target === el && out(e);
    };
    const up = (e: PointerEvent) => {
      const ok = outDown.current && e.target === el && out(e);
      outDown.current = false;
      if (ok) void closeDialog(el);
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointerup", up);
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointerup", up);
    };
  }, [closedBy]);

  return (
    <dialog
      ref={(n) => {
        elRef.current = n;
        if (typeof ref === "function") ref(n);
        else if (ref) ref.current = n;
      }}
      data-slot="dialog-content"
      data-surface="artifact"
      aria-labelledby={ctx?.hasTitle ? ctx.titleId : undefined}
      className={`m-auto w-full max-w-[min(32rem,calc(100%-2rem))] max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto overscroll-contain rounded-sm border border-line shadow-modal text-ink t-prose open:grid backdrop:overflow-hidden backdrop:overscroll-contain ${pad === "normal" ? "gap-4 p-4" : "gap-0 p-0"}`}
      onCancel={(e) => {
        onCancel?.(e);
        if (e.defaultPrevented) return;
        if (closedBy === "none") return void e.preventDefault();
        if (!supportsExit() && elRef.current) {
          e.preventDefault();
          void closeDialog(elRef.current);
        }
      }}
      onClose={(e) => {
        e.currentTarget.returnValue = "";
        onClose?.(e);
        ctx?.setOpen(false);
      }}
      {...({ closedby: closedBy } as Record<string, unknown>)}
      {...props}
    >
      {showCloseButton ? (
        <div className="absolute top-2 right-2">
          <Button
            data-slot="dialog-close"
            label="Close"
            icon={X}
            kind="quiet"
            onClick={() =>
              elRef.current?.open ? void closeDialog(elRef.current) : ctx?.setOpen(false)
            }
          />
        </div>
      ) : null}
      {children}
    </dialog>
  );
}

export const DialogHeader = (props: Omit<ComponentProps<"div">, "className">) => (
  <div data-slot="dialog-header" className="flex flex-col gap-1 pr-7" {...props} />
);

export function DialogTitle({
  hidden,
  ...props
}: Omit<ComponentProps<"h1">, "className" | "hidden"> & { hidden?: boolean }) {
  const ctx = use(DialogCtx);
  useEffect(() => {
    ctx?.setHasTitle(true);
    return () => ctx?.setHasTitle(false);
  }, [ctx]);
  return (
    <h1
      id={ctx?.titleId}
      data-slot="dialog-title"
      className={hidden ? "sr-only" : "t-title text-ink"}
      {...props}
    />
  );
}
