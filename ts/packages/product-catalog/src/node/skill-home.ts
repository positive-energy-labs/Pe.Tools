import path from "node:path";
import { userRoot } from "@pe/host-contracts/node/product-paths";

/** Codex reads repo skills from `.agents/skills` under its cwd; Claude Code from `.claude/skills`. */
export const peaStandardSkillsRoot = path.join(".agents", "skills");

/** The user home, where `Skills/` is authored; the Documents user root when omitted. */
export interface PeaProductHomeOptions {
  productHomePath?: string;
}

export function resolvePeaProductHomePath(options: PeaProductHomeOptions = {}): string {
  return path.resolve(readEnvPath(options.productHomePath) ?? userRoot());
}

function readEnvPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
