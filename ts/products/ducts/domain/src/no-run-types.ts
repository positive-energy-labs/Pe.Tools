export interface NoRunReason {
  kind: "open" | "capped" | "flowless-terminal" | "foreign-terminal" | "no-fan-path";
  at: number;
  connector?: number;
  text: string;
}
export interface NoRunBranch {
  elements: number[];
  reasons: NoRunReason[];
}
