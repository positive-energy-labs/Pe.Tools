import { createContext, useContext, type ComponentType, type ReactNode } from "react";
export interface OpenOutcome {
  readonly kind: "ok" | "refused" | "advisory";
  readonly label: string;
}
export interface OpenOwner {
  busy(): string | null;
  control(
    id: string,
    input: { request: Readonly<Record<string, unknown>>; refusal?: string | null },
  ): { run(): Promise<OpenOutcome> };
}
export const OpenOwnerContext = createContext<OpenOwner | null>(null);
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
