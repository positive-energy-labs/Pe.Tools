import type { AppSurface } from "@pe/host-contracts/agent";

type OptionScope = "user" | "machine" | "route" | "page" | "window";
interface OptionBinding<T> {
  read: () => T;
  write: (value: T) => void;
  subscribe?: (listener: () => void) => () => void;
}
type OptionBase = {
  id: string;
  label: string;
  scope: OptionScope;
  description?: string;
  surfaces: readonly AppSurface[];
  projections: readonly ("quick" | "form")[];
};
export type SettingsOption = OptionBase &
  (
    | { kind: "boolean"; binding: OptionBinding<boolean> }
    | {
        kind: "choice";
        choices: readonly { value: string; label: string; title: string }[];
        binding: OptionBinding<string>;
      }
  );
/** Durable options bind an external owner, never a mounted Page or window instance. */
export type GlobalOption = SettingsOption & { scope: "user" | "machine" | "route" };
export type OptionContribution = {
  owner: symbol;
  route: string;
  name: string;
  options: readonly SettingsOption[];
};

/** Stores live bindings, never a second copy of an owner's values. */
export function createPageOptions() {
  let current: OptionContribution | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    read: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    claim: (contribution: OptionContribution) => {
      current = contribution;
      notify();
    },
    release: (owner: symbol) => {
      if (current?.owner !== owner) return;
      current = null;
      notify();
    },
    write: (owner: symbol, invoke: () => void) => {
      if (current?.owner === owner) invoke();
    },
  };
}
export type PageOptions = ReturnType<typeof createPageOptions>;
