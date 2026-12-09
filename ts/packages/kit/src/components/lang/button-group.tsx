import type { ReactNode } from "react";
import "./lang.css";

/** A row of controls yields labels before icons and never wraps. */
export function ButtonGroup({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div
      data-slot="button-group"
      className="flex min-w-0 max-w-full flex-nowrap items-center gap-1 [&>*]:min-w-0 [&>*]:shrink [&_[data-slot=button]]:min-h-(--control-h) [&_[data-slot=button]:has(svg)]:min-w-(--control-h) [&_[data-slot=button]:has(svg)]:flex-[0_1_auto]"
      role={label ? "group" : undefined}
      aria-label={label}
    >
      {children}
    </div>
  );
}
