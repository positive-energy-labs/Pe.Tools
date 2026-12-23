import { createContext, use, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const BandDestination = createContext<{ node: HTMLElement | null } | null>(null);

export function RouteBand({ children }: { children: ReactNode }) {
  const node = use(BandDestination)?.node ?? null;
  return node ? createPortal(children, node) : null;
}
