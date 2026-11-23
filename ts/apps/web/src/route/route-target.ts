/** Where a route acts: its `?target` pin, else the machine's sole user document as a fallback. */
import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
import { useMemo, useRef } from "react";
import {
  machineInventory,
  resolveCallTarget,
  resolveInventoryDocument,
  type Machine,
  type DocumentKey,
  type DocumentRequest,
  type ExecutionTarget,
  type Reading,
  type TargetResolution,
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
import { observedDocumentAccess, soleUserDocument } from "#/workbench/sole-user-document";
import { useOwned } from "#/shell/owner";

export interface BindingLost {
  readonly title: string | null;
  readonly sentence: string;
}

export const targetOwner = (
  input: {
    readonly target: ExecutionTarget | null;
    readonly history?: unknown;
  },
  key: DocumentKey | null,
): string | null => {
  if (input.history) return null;
  if (input.target?.kind === "document") return key ?? input.target.key ?? null;
  return key ?? (input.target ? JSON.stringify(input.target) : null);
};

export { parseTarget } from "./target-codec";
import { parseTarget } from "./target-codec";

export type TargetProvenance =
  | { source: "url-pin"; raw: string }
  | { source: "sole-document" }
  | { source: "seed" | "none" };

/**
 * The route's Target: a `?target` pin resolved against the live inventory; with no pin, a fallback to
 * the machine's sole user document; else the route refuses until a document is chosen. Resolving
 * the fallback never writes target, head, or authority; explicit human actions remain subject to
 * existing freshness/admission. The selected conversation never defaults it.
 */
export function retainSoleDocument(
  machine: Machine | null,
  last: DocumentRequest | null,
  live: ReturnType<typeof targetInventory> | null = null,
) {
  const inventory = machineInventory(machine ?? undefined);
  const busy =
    inventory.kind !== "ready" ||
    Object.values(inventory.sessions).some((s) => s.kind !== "ready") ||
    (machine?.revit.sessions?.some(
      (s) => "process" in s.row && s.row.process != null && s.attachment === null,
    ) ??
      false);
  // Keep the tab's default through uncertainty and while its exact lifetime stays open. Once
  // live inventory answers, it decides which lifetimes are open even if the Machine census lags.
  const liveAnswered = live?.kind === "ready";
  const observed = liveAnswered ? live : inventory;
  const held = last && resolveCallTarget({ needs: "document" }, [last], observed);
  const keep = liveAnswered ? held?.kind !== "choose" : busy || held?.kind === "resolved";
  const request =
    last && keep
      ? last
      : liveAnswered
        ? liveSoleDocument(live)
        : busy
          ? null
          : soleUserDocument(machine);
  const bound = request && resolveInventoryDocument(request.key, observed);
  const access =
    bound?.kind === "resolved" && bound.target.kind === "document"
      ? observedDocumentAccess(machine, bound.target.ref)
      : null;
  return { request: access?.kind === "pea" ? null : request, busy };
}

/**
 * The live inventory can establish a sole open lifetime before the Machine census classifies its
 * access. `retainSoleDocument` excludes Pea's document once it has evidence for that exact ref.
 */
function liveSoleDocument(
  live: Extract<ReturnType<typeof targetInventory>, { kind: "ready" }>,
): DocumentRequest | null {
  const sessions = Object.entries(live.sessions);
  if (sessions.length !== 1) return null;
  const found = sessions[0]?.[1];
  const key = found?.kind === "ready" && found.values.length === 1 ? found.values[0]?.key : null;
  return key ? { kind: "document", key } : null;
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
  const resolution: TargetResolution = useMemo(() => {
    if (seed) return { kind: "resolved", target: seed.target ?? { kind: "host" } };
    if (!manifest.needs) return { kind: "resolved", target: { kind: "host" } };

    const result = chosen
      ? resolveInventoryDocument(chosen, inventoryView)
      : resolveCallTarget({ needs: "document" }, sole ? [sole] : [], inventoryView);
    if (result.kind !== "resolved" || result.target.kind !== "document") return result;

    const ref = result.target.ref;
    if (manifest.needs === "session")
      return { kind: "resolved", target: { kind: "session", session: ref.session } };
    const observed = inventoryView.kind === "ready" ? inventoryView.sessions[ref.session] : null;
    const key = result.target.key;
    const doc = observed?.kind === "ready" ? observed.values.find((row) => row.key === key) : null;
    if (
      (manifest.needs === "family" || manifest.needs === "project") &&
      doc?.kind !== manifest.needs
    )
      return { kind: "choose", reason: "wrong-document-kind" };
    return result;
  }, [seed, manifest.needs, inventoryView, sole, chosen]);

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
