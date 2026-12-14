import { createContext, use, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";

/** The head a dock gives its route (the tool head, or Pea's): where the route's band draws. */
export const BandDestination = createContext<{ node: HTMLElement | null } | null>(null);

export function RouteBand({ children }: { children: ReactNode }) {
  const visible = use(RouteVisibility);
  const node = use(BandDestination)?.node ?? null;
  return visible && node ? createPortal(children, node) : null;
}
