import { createContext, useContext, type ReactNode } from "react";
import type { ReadingState } from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { FanPort } from "@pe/ducts-web/calc/model";

export const DuctsOwner = createContext<{
  selected: string;
  select(selected: string): void;
  fanRoster: readonly FanPort[];
  meshes?: SceneMeshes;
  commands?: (row?: unknown) => ReactNode;
} | null>(null);

export function PaneCommands({ row }: { row?: unknown }) {
  return useContext(DuctsOwner)?.commands?.(row) ?? null;
}

export const commands = (row?: unknown): ReactNode => <PaneCommands row={row} />;

export function ReadingAbsent({ reading }: { reading: ReadingState<unknown> }) {
  return reading.state === "refused" || reading.state === "stale" ? (
    <OutcomeLine
      kind="refused"
      label="Unavailable"
      says={reading.reason ?? "Reading unavailable"}
    />
  ) : (
    <p role="status" className="p-2 t-small text-ink-2">
      Loading…
    </p>
  );
}
