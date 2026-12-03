import type {
  DocumentKey,
  DocumentLineageEvent,
  NavigationThread,
  OpenFence,
  PlacesFile,
} from "@pe/agent-contracts";
import type { ReadingOutcome } from "@pe/runtime/basis";
import type { z } from "zod";
import type {
  ShellDomain,
  ShellFrame,
  ShellRuns,
  ShellVector,
  shellWorkSchema,
} from "../../../packages/agent-contracts/src/shell-state.ts";

export type ShellRoster = Readonly<{
  documents: readonly { readonly key: DocumentKey; readonly fence: OpenFence | null }[];
  sessions: unknown;
  lineage: readonly DocumentLineageEvent[];
}>;
export type Threads = {
  selected: string | null;
  directory: readonly NavigationThread[];
};
export type Update = Partial<{
  Machine: ReadingOutcome<unknown, string>;
  Inventory: ReadingOutcome<
    Omit<ShellRoster, "lineage"> & { saveAs: readonly DocumentLineageEvent[] },
    string
  >;
  Places: ReadingOutcome<PlacesFile, string>;
  Work: ReadingOutcome<z.infer<typeof shellWorkSchema>, string>;
  Runs: ReadingOutcome<ShellRuns, string>;
  Threads: ReadingOutcome<Threads, string>;
}>;
export type HostFrame<D extends ShellDomain> = Omit<ShellFrame, "domain" | "outcome"> & {
  domain: D;
  outcome: Required<Update>[D];
};
export type HostCut = { readonly [D in ShellDomain]: HostFrame<D> };
export const entries = <T>(read: (domain: ShellDomain) => T) => ({
  Machine: read("Machine"),
  Inventory: read("Inventory"),
  Places: read("Places"),
  Work: read("Work"),
  Runs: read("Runs"),
  Threads: read("Threads"),
});

export function cutOf(frame: <D extends ShellDomain>(domain: D) => HostFrame<D>): HostCut {
  return Object.freeze({
    Machine: frame("Machine"),
    Inventory: frame("Inventory"),
    Places: frame("Places"),
    Work: frame("Work"),
    Runs: frame("Runs"),
    Threads: frame("Threads"),
  });
}

export function makeFrame<D extends ShellDomain>(
  domain: D,
  vector: ShellVector,
  outcome: Required<Update>[D],
  hostStart: string,
): HostFrame<D> {
  return immutable({
    domain,
    basis: vector[domain],
    vector,
    outcome,
    ...(domain === "Places" && { hostStart }),
  });
}

export function value<T>(outcome: ReadingOutcome<T, string>): T {
  if (outcome.kind === "failure") throw Error(outcome.error);
  return outcome.value;
}

// Own the published postimage, including nested arrays and records the source may later mutate.
export const immutable = <T>(value: T): T => {
  const copy = structuredClone(value);
  function freeze(node: unknown) {
    if (node === null || typeof node !== "object" || Object.isFrozen(node)) return;
    for (const child of Object.values(node)) freeze(child);
    Object.freeze(node);
  }
  freeze(copy);
  return copy;
};

// What an Inventory read fences on. `sessions` is a Revit sample, so a read holds across it.
export const inventoryIdentity = ({ Inventory: { outcome } }: HostCut) =>
  outcome.kind === "success" && [outcome.value.documents, outcome.value.saveAs];
