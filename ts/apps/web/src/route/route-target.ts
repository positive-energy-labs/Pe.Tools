export interface BindingLost {
  readonly title: string | null;
  readonly sentence: string;
}

export { parseTarget } from "./target-codec";
export { useKernelRouteTarget as useRouteTarget } from "#/shell/kernel-root";

export type TargetProvenance =
  | { source: "url-pin"; raw: string }
  | { source: "sole-document" }
  | { source: "seed" | "none" };
