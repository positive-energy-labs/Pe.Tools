import { useState, type ReactNode } from "react";
import { BandDestination } from "../navigation/route-controls";

/** Standalone route journeys supply the same band outlet as a docked route. */
export function StandaloneBand({ children }: { children: ReactNode }) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  return (
    <BandDestination value={{ node }}>
      <div ref={setNode} />
      {children}
    </BandDestination>
  );
}
