import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
import type { DocumentRequest, Machine, ExecutionTarget, Reading } from "@pe/agent-contracts";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createContext, useContext, useMemo, useRef, useSyncExternalStore } from "react";
import {
  readingAtom,
  inventoryOf,
  previousOf,
  targetInventory,
  retainTargetInventory,
} from "#/host/resource-state";
import { peReadings } from "#/host/resource-stream";
import { parseTarget } from "#/route/target-codec";
import { useOwned } from "./owner";
import { readSoleTarget, type createShellKernel, type ShellFrame } from "./kernel";

type ShellKernel = ReturnType<typeof createShellKernel>;
type KernelScope = ShellKernel & {
  snapshot: ShellFrame;
  view: ReturnType<ShellKernel["frame"]["view"]>;
};
export const KernelContext = createContext<KernelScope | null>(null);
const NO_PUBLICATIONS: ReturnType<ShellKernel["root"]["publications"]["read"]> = [];
const emptyPublications = () => NO_PUBLICATIONS;
const noPublicationSubscription = () => () => {};
export function usePlaceVerbs(route: string | null) {
  const owner = useContext(KernelContext)?.root.publications;
  const published = useSyncExternalStore(
    owner?.subscribe ?? noPublicationSubscription,
    owner?.read ?? emptyPublications,
    emptyPublications,
  );
  return published.find((entry) => entry.view.route === route && entry.current())?.view.verbs ?? [];
}
export function useKernelFrame() {
  const scope = useContext(KernelContext);
  return scope ? { frame: scope.frame, snapshot: scope.snapshot, view: scope.view } : null;
}

/** The frame reads the same target projection as a detached drawing, with its version fence. */
export function useTargetReader() {
  const shell = useKernelFrame();
  return {
    target: (input: Parameters<ShellKernel["frame"]["target"]>[1]) =>
      shell ? shell.frame.target(shell.view, input) : { kind: "checking" as const },
    draftTarget: (pin: string | undefined, machine: Machine | null) =>
      shell ? shell.frame.draftTarget(shell.view, pin, machine) : null,
  };
}

export function useKernelRouteTarget(
  manifest: { readonly needs?: "session" | "document" | "project" | "family" },
  registry: AtomRegistry.AtomRegistry,
  seed: { target?: ExecutionTarget } | undefined,
  target: string | null,
) {
  const inventory = useMemo(
    () =>
      seed
        ? null
        : readingAtom<{ sessions: BridgeSessionListEntry[] }>({ kind: "inventory" }, peReadings),
    [seed],
  );
  const inventoryResult: Reading<{ sessions: BridgeSessionListEntry[] }> = useOwned(
    registry,
    inventory,
  ) ?? { state: "absent" };
  const machineAtom = useMemo(
    () => (seed || target ? null : readingAtom<Machine>({ kind: "machine" }, peReadings)),
    [seed, target],
  );
  const machineResult = useOwned(registry, machineAtom);
  const lastInventory = useRef<ReturnType<typeof targetInventory>>({ kind: "checking" });
  const inventoryView = retainTargetInventory(
    targetInventory(inventoryResult),
    lastInventory.current,
  );
  lastInventory.current = inventoryView;
  const lastSole = useRef<DocumentRequest | null>(null);
  const held = readSoleTarget(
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
  const { target: readTarget } = useTargetReader();
  const resolution = readTarget({
    needs: manifest.needs,
    seed,
    key: chosen,
    sole,
    inventory: inventoryView,
  });

  const docs = inventoryOf(previousOf(inventoryResult)?.sessions ?? []).flatMap(
    (session) => session.openDocuments ?? [],
  );
  const titleByKey = useRef(new Map<string, string>());
  for (const doc of docs) if (doc.key) titleByKey.current.set(doc.key, doc.title);
  const title = chosen ? (titleByKey.current.get(chosen) ?? null) : null;
  const bindingLost =
    chosen && resolution.kind === "choose" && resolution.reason === "document-closed"
      ? { title, sentence: `The document this page names is closed${title ? ` (${title})` : ""}.` }
      : null;
  const resolved =
    resolution.kind === "resolved" && resolution.target.kind === "document"
      ? resolution.target
      : null;
  const documentKey = chosen ?? resolved?.key ?? null;
  const documentTitle = documentKey ? (titleByKey.current.get(documentKey) ?? null) : null;
  return { busy, several, resolution, bindingLost, documentKey, documentTitle };
}

export function useKernel() {
  const kernel = useContext(KernelContext);
  if (!kernel) throw Error("Shell kernel is outside the root");
  return kernel;
}
