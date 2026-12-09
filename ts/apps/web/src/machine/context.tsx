import { createContext, useContext, type ComponentType, type ReactNode } from "react";
export interface OpenOutcome {
  state: string;
  outcome?: { state: string };
  receipt?: { key: string };
  refusal?: { message: string };
}
export interface OpenOwner {
  /** The control whose command is in flight, or null. */
  busy(): string | null;
  /** One control's send: `request` is the command's input; a `refusal` refuses it unsent. */
  control(
    id: string,
    input: { request: Readonly<Record<string, unknown>>; refusal?: string | null },
  ): { run(): Promise<OpenOutcome> };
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
