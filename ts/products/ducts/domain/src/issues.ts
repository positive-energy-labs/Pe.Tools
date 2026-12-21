import type { DuctsSnapshotWalk } from "@pe/host-contracts/generated";

export type IssueKind = DuctsSnapshotWalk.Res.DuctIssueKind;
export type Blocks = "walkable" | "budgetable" | "none";

export const ISSUE_BLOCKS: Record<IssueKind, Blocks> = {
  "open-end": "walkable",
  loop: "walkable",
  "no-terminal-flow": "walkable",
  "no-component-drop": "budgetable",
  "default-flex-roughness": "budgetable",
  stub: "none",
  "implausible-size": "none",
  inline: "none",
  "air-type-change": "none",
  "high-velocity": "none",
};
