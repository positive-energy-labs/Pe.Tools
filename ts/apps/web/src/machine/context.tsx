import type { instancesActions } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { createContext, useContext } from "react";
export interface OpenOutcome {
  readonly kind: "ok" | "refused" | "advisory";
  readonly label: string;
}
type Actions = typeof instancesActions;
export type RevitCommand<K extends keyof Actions = keyof Actions> = {
  [A in K]: { key: A; input: z.output<Actions[A]["input"]> };
}[K];
export interface OpenOwner {
  busy: boolean;
  run(command: RevitCommand, refusal?: string | null): Promise<OpenOutcome>;
}
export const OpenOwnerContext = createContext<OpenOwner | null>(null);
export function useOpenOwner() {
  const owner = useContext(OpenOwnerContext);
  if (!owner) throw Error("Open controls need a scope");
  return owner;
}
