import { createContext, useContext, type ReactNode } from "react";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { FanPort } from "@pe/ducts-web/calc/model";
export const DuctsOwner = createContext<{
  selected: string;
  select(selected: string): void;
  cells: import("./context.ts").DuctsDrawContext["cells"];
  fanRoster: readonly FanPort[];
  meshes?: SceneMeshes;
  commands?: (row?: unknown, compact?: boolean) => ReactNode;
} | null>(null);
export function PaneCommands({ row, compact }: { row?: unknown; compact?: boolean }) {
  return useContext(DuctsOwner)?.commands?.(row, compact) ?? null;
}
export const commands = (row?: unknown, compact?: boolean): ReactNode => (
  <PaneCommands row={row} compact={compact} />
);
