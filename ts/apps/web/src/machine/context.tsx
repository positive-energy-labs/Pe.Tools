import {
  createContext,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import type { OpenPageState } from "./open-page";
import type { ReadingState } from "@pe/agent-contracts/route";
export interface OpenOutcome {
  state: string;
  outcome?: { state: string };
  receipt?: { key: string };
  refusal?: { message: string };
}
export interface OpenOwner {
  subscribe(listener: () => void): () => void;
  version(): number;
  busy(): unknown | null;
  fixture: { name: string } | null;
  view: { read(): { page: OpenPageState }; setPage(patch: Partial<OpenPageState>): unknown };
  readings: { get(id: string): ReadingState; mount(ids: readonly string[]): () => void };
  control(
    id: string,
    input?: unknown,
  ): { refusal: string | null; label: string; run(): Promise<OpenOutcome> };
}
export const OpenOwnerContext = createContext<OpenOwner | null>(null);
/** The browser root supplies the companion owner without making route source closures import it. */
export const OpenControlsFactory = createContext<ComponentType<{ children: ReactNode }> | null>(
  null,
);
export function OpenControlScope({ children }: { children: ReactNode }) {
  const owner = useContext(OpenOwnerContext);
  const Controls = useContext(OpenControlsFactory);
  if (owner) return children;
  if (!Controls) throw Error("Open controls need a shell owner");
  return <Controls>{children}</Controls>;
}
export function useOpenOwner() {
  const owner = useContext(OpenOwnerContext);
  if (!owner) throw Error("Open controls need a scope");
  useSyncExternalStore(owner.subscribe, owner.version, owner.version);
  return owner;
}
export function outcomeOf(result: OpenOutcome) {
  if (result.state === "done" && result.receipt)
    return {
      kind: "receipt" as const,
      label: `${result.receipt.key} ${result.outcome?.state ?? result.state}`,
    };
  if (result.refusal) return { kind: "refused" as const, label: result.refusal.message };
  return { kind: "advisory" as const, label: result.outcome?.state ?? result.state };
}
