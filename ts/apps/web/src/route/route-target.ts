/** Where a route acts: its `?target` pin, else the machine's sole user document as a fallback. */
import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
import { useMemo, useRef } from "react";
import {
  type DocumentRequest,
  type Machine,
  type ExecutionTarget,
  type Reading,
} from "@pe/agent-contracts";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { peReadings } from "#/host/resource-stream";
import {
  readingAtom,
  inventoryOf,
  previousOf,
  targetInventory,
  retainTargetInventory,
} from "#/host/resource-state";
import { useOwned } from "#/shell/owner";
import { createShellKernel } from "#/shell/kernel";
import { retainSoleDocument } from "#/workbench/sole-user-document";
export { retainSoleDocument } from "#/workbench/sole-user-document";
import { useKernelFrame } from "#/shell/kernel-root";

export interface BindingLost {
  readonly title: string | null;
  readonly sentence: string;
}

export { parseTarget } from "./target-codec";
import { parseTarget } from "./target-codec";

export type TargetProvenance =
  | { source: "url-pin"; raw: string }
  | { source: "sole-document" }
  | { source: "seed" | "none" };

/** A standalone route may be mounted without the browser composition. */
export function useTargetReader() {
  const shell = useKernelFrame();
  const installed = shell?.frame;
  const frame = useMemo(
    () =>
      installed ??
      createShellKernel({
        savePlaces: async () => ({ kind: "refused", reason: "closed" }),
      }).frame,
    [installed],
  );
  return { frame, view: shell?.view ?? frame.view() };
}

export function useRouteTarget(
  manifest: { readonly needs?: "session" | "document" | "project" | "family" },
  registry: AtomRegistry.AtomRegistry,
  seed: { target?: ExecutionTarget } | undefined,
  target: string | null,
) {
  const inventory = useMemo(
    () => (seed ? null : readingAtom({ kind: "inventory" }, peReadings)),
    [seed],
  );
  const inventoryResult = (useOwned(registry, inventory) ?? {
    state: "absent",
  }) as Reading<unknown>;
  const machineAtom = useMemo(
    () => (seed || target ? null : readingAtom({ kind: "machine" }, peReadings)),
    [seed, target],
  );
  const machineResult = useOwned(registry, machineAtom) as Reading<Machine> | null;
  const lastInventory = useRef<ReturnType<typeof targetInventory>>({ kind: "checking" });
  const inventoryView = retainTargetInventory(
    targetInventory(inventoryResult as Parameters<typeof targetInventory>[0]),
    lastInventory.current,
  );
  lastInventory.current = inventoryView;
  const lastSole = useRef<DocumentRequest | null>(null);
  const held = retainSoleDocument(
    machineResult ? (previousOf(machineResult) ?? null) : null,
    lastSole.current,
    inventoryView,
  );
  const sole = target || seed ? null : held.request;
  lastSole.current = sole;
  // With no pin and more than one document open, no census can make one of them the sole
  // document: the person must choose, so nothing is pending.
  const several =
    !target &&
    !sole &&
    inventoryView.kind === "ready" &&
    Object.values(inventoryView.sessions).reduce(
      (count, session) => count + (session.kind === "ready" ? session.values.length : 0),
      0,
    ) > 1;
  const busy =
    !seed &&
    !several &&
    (inventoryResult.state !== "ready" ||
      (!target && (held.busy || machineResult?.state !== "ready")));
  const chosen = parseTarget(target);
  const { frame, view } = useTargetReader();
  const resolution = frame.target(view, {
    needs: manifest.needs,
    seed,
    key: chosen,
    sole,
    inventory: inventoryView,
  });

  const docs = inventoryOf(
    previousOf(inventoryResult as Reading<{ sessions: BridgeSessionListEntry[] }>)?.sessions ?? [],
  ).flatMap((session) => session.openDocuments ?? []);
  const titleByKey = useRef(new Map<string, string>());
  for (const doc of docs) if (doc.key) titleByKey.current.set(doc.key, doc.title);
  const title = chosen ? (titleByKey.current.get(chosen) ?? null) : null;
  const bindingLost: BindingLost | null =
    chosen && resolution.kind === "choose" && resolution.reason === "document-closed"
      ? { title, sentence: `The document this page names is closed${title ? ` (${title})` : ""}.` }
      : null;
  const resolved =
    resolution.kind === "resolved" && resolution.target.kind === "document"
      ? resolution.target
      : null;
  const documentKey = chosen ?? resolved?.key ?? null;
  const targetProvenance: TargetProvenance = seed
    ? { source: "seed" }
    : target
      ? { source: "url-pin", raw: target }
      : sole
        ? { source: "sole-document" }
        : { source: "none" };
  return {
    inventoryResult,
    busy,
    several,
    resolution,
    bindingLost,
    documentKey,
    targetProvenance,
  };
}
