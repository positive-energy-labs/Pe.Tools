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
import { mergeRefs } from "./top-layer";

type DialogCtx = {
  open: boolean;
  setOpen: (open: boolean) => void;
  closedBy: "any" | "closerequest";
  titleId: string;
  hasTitle: boolean;
  titled: (on: boolean) => void;
};
const DialogContext = createContext<DialogCtx | null>(null);

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Only Escape (a close request) dismisses; a press outside does not. */
  disablePointerDismissal?: boolean;
  children: ReactNode;
}

/** A native modal `<dialog>`: `closedby` owns light dismiss, base.css owns its entry and exit motion. */
export function Dialog({
  open,
  defaultOpen = false,
  onOpenChange,
  disablePointerDismissal,
  children,
}: DialogProps) {
  const [own, setOwn] = useState(defaultOpen);
  const [hasTitle, titled] = useState(false);
  const ctx: DialogCtx = {
    open: open ?? own,
    setOpen: (next) => {
      if (open === undefined) setOwn(next);
      onOpenChange?.(next);
    },
    closedBy: disablePointerDismissal ? "closerequest" : "any",
    titleId: useId(),
    hasTitle,
    titled,
  };
  return <DialogContext value={ctx}>{children}</DialogContext>;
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
  onClose,
  ...props
}: DialogContentProps) {
  const ctx = use(DialogContext);
  const elRef = useRef<HTMLDialogElement | null>(null);
  const open = ctx?.open ?? false;

  useEffect(() => {
    const el = elRef.current;
    if (open && !el?.open) el?.showModal();
    else if (!open && el?.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={mergeRefs(elRef, ref)}
      data-slot="dialog-content"
      data-surface="artifact"
      aria-labelledby={ctx?.hasTitle ? ctx.titleId : undefined}
      className={`m-auto w-full max-w-[min(32rem,calc(100%-2rem))] max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto overscroll-contain rounded-sm border border-line shadow-modal text-ink t-prose open:grid backdrop:overflow-hidden backdrop:overscroll-contain ${pad === "normal" ? "gap-4 p-4" : "gap-0 p-0"}`}
      onClose={(e) => {
        e.currentTarget.returnValue = "";
        onClose?.(e);
        ctx?.setOpen(false);
      }}
      {...({ closedby: ctx?.closedBy ?? "any" } as Record<string, unknown>)}
      {...props}
    >
      {showCloseButton ? (
        <div className="absolute top-2 right-2">
          <Button
            data-slot="dialog-close"
            label="Close"
            icon={X}
            kind="quiet"
            onClick={() => (elRef.current?.open ? elRef.current.close() : ctx?.setOpen(false))}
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
  const ctx = use(DialogContext);
  useEffect(() => {
    ctx?.titled(true);
    return () => ctx?.titled(false);
  }, [ctx?.titled]);
  return (
    <h1
      id={ctx?.titleId}
      data-slot="dialog-title"
      className={hidden ? "sr-only" : "t-title text-ink"}
      {...props}
    />
  );
}
