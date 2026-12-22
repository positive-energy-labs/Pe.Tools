import type { Provisional } from "@pe/ducts-domain/calc-runs";

import type { Split } from "@pe/ducts-domain/duct-systems/loss-split";

type TreeKind = "system" | "run" | "leg" | "element";

export interface TreeNode {
  key: string;
  kind: TreeKind;
  name: string;
  id: number | null;
  total: number | null;
  self: number | null;
  ft: number | null;
  selfFt: number | null;
  rate: number | null;
  unpriced: { word: string; why: string } | null;
  split: Split | null;
  scale: number | null;
  partial?: boolean;
  critical: "pe" | "longest" | null;
  provisional: Provisional;
  level: string | null;
  terminal: number | null;
  message?: string | null;
  children: TreeNode[];
}
