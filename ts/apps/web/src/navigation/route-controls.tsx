import { createContext, use, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The head a dock gives its route (the tool head, or Pea's): where the route's band draws. */
export const BandDestination = createContext<{ node: HTMLElement | null } | null>(null);

export function RouteBand({ children }: { children: ReactNode }) {
  const node = use(BandDestination)?.node ?? null;
  return node ? createPortal(children, node) : null;
}
