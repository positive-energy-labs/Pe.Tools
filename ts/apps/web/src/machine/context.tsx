import type { instancesActions } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { createContext, useContext } from "react";
export interface OpenOutcome {
  readonly kind: "ok" | "refused" | "advisory";
  readonly label: string;
  readonly result?: unknown;
}
export interface RevitNotice {
  readonly kind: OpenOutcome["kind"] | "error";
  readonly text: string;
  readonly detail: string;
}
type Actions = typeof instancesActions;
export type RevitCommand<K extends keyof Actions = keyof Actions> = {
  [A in K]: { key: A; input: z.output<Actions[A]["input"]> };
}[K];
export interface OpenOwner {
  busy: ReadonlySet<string>;
  revits: Readonly<
    Record<string, { readonly was: readonly string[]; readonly notice: RevitNotice | null }>
  >;
  tell(launchId: string, notice: RevitNotice | null, now?: string): void;
  run(slot: string, command: RevitCommand, refusal?: string | null): Promise<OpenOutcome>;
}
export const OpenOwnerContext = createContext<OpenOwner | null>(null);
export function useOpenOwner() {
  const owner = useContext(OpenOwnerContext);
  if (!owner) throw Error("Open controls need a scope");
  return owner;
}
