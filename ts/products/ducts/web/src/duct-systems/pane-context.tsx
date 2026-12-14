import { createContext, useContext, type ReactNode } from "react";
import type { ReadingState } from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { DuctsRosterResponse } from "@pe/ducts-contract/fans/calc-read";

type FanPort = DuctsRosterResponse["rows"][number];

export const DuctsOwner = createContext<{
  selected: string;
  select(selected: string): void;
  fanRoster: readonly FanPort[];
  search?: Readonly<Record<string, unknown>>;
  meshes?: SceneMeshes;
  commands?: (row?: unknown, compact?: boolean) => ReactNode;
} | null>(null);

export function PaneCommands({ row, compact }: { row?: unknown; compact?: boolean }) {
  return useContext(DuctsOwner)?.commands?.(row, compact) ?? null;
}

export const commands = (row?: unknown, compact?: boolean): ReactNode => (
  <PaneCommands row={row} compact={compact} />
);

export function ReadingAbsent({ reading }: { reading: ReadingState<unknown> }) {
  return reading.state === "refused" || reading.state === "stale" ? (
    <OutcomeLine kind="refused" text={reading.reason ?? "Reading unavailable"} />
  ) : null;
}
