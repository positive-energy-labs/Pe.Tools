import { browserAddress } from "../shell/browser-address";
import { createContext, useContext, type ReactNode } from "react";
import {
  revitTarget,
  type ElementTarget,
  type RevitElementReference,
  type RevitObservationScope,
} from "./element-target.ts";
import {
  documentActTargetSchema,
  sameOpenFence,
  type DocumentActTarget,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import {
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  type OpRequestOf,
  type OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { hostFetch } from "../host/runtime.ts";

export type NativeObservation = {
  scope: RevitObservationScope | null;
  /** When supplied, only references actually present in this displayed read may be targeted. */
  references?: readonly RevitElementReference[];
};

const Observation = createContext<NativeObservation>({ scope: null });
export const useNativeObservation = () => useContext(Observation);

export function NativeObservationScope({
  value,
  children,
}: {
  value: NativeObservation;
  children: ReactNode;
}) {
  return (
    <Observation value={value}>
      <RevitTarget scope={value.scope}>{children}</RevitTarget>
    </Observation>
  );
}

/** Layout-transparent target boundary: ids are never declared without their scope, and a null
 * scope is a boundary too (`elementTargetOf` reads the nearest `data-revit-scope`). */
export const RevitTarget = (p: {
  ids?: readonly number[];
  scope: object | null;
  children: ReactNode;
}) => (
  <div
    data-revit-target=""
    data-revit-scope={JSON.stringify(p.scope)}
    {...revitTarget(p.ids)}
    className="contents"
  >
    {p.children}
  </div>
);

/** A missing captured member refuses; authored numbers cannot invent a native reference. */
const referenceIndexes = new WeakMap<
  readonly RevitElementReference[],
  ReadonlyMap<number, RevitElementReference>
>();

export function observedElements(
  observation: NativeObservation,
  ids: readonly number[],
): ElementTarget {
  const references = observation.references;
  if (!references) return { scope: observation.scope, ids };
  let byId = referenceIndexes.get(references);
  if (!byId) {
    const index = new Map<number, RevitElementReference>();
    // Preserve the first captured reference, as Array.find did. A new capture gets a new index.
    for (const ref of references)
      if (ref.elementId != null && !index.has(ref.elementId)) index.set(ref.elementId, ref);
    referenceIndexes.set(references, (byId = index));
  }
  return {
    scope: observation.scope,
    ids: [],
    refs: ids.map((id) => byId.get(id) ?? { elementId: null }),
  };
}

/** Keep response authority when a native read will feed a later action. */
export async function readFamilyPlacements(
  request: OpRequestOf<"revit.resolve.family-instances">,
  /** The displayed observation's exact lifetime; the reply must confirm it ran there. */
  act: DocumentActTarget,
): Promise<
  | {
      kind: "read";
      data: OpResponseOf<"revit.resolve.family-instances">;
      document: DocumentKey;
      requestId: string;
    }
  | { kind: "refused"; code: string; message: string }
> {
  const key = "revit.resolve.family-instances";
  const response = await createPeClient(undefined, hostFetch).response(
    "operation.call",
    { body: { key, request } },
    {
      headers: {
        [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(act.key),
        [HOST_RPC_ORIGIN_HEADER]: `web:${browserAddress().pathname}`,
      },
    },
  );
  if (!response.ok) throw new Error(`${key}: ${(await readPeError(response)).message}`);
  const requestId = response.headers.get("x-pe-native-request-id");
  let resolved: DocumentActTarget | null = null;
  try {
    const key = response.headers.get("x-pe-resolved-document-key");
    const fence = response.headers.get("x-pe-resolved-fence");
    const parsed = documentActTargetSchema.safeParse({
      key: key ? decodeURIComponent(key) : null,
      fence: fence ? JSON.parse(decodeURIComponent(fence)) : null,
    });
    if (parsed.success) resolved = parsed.data;
  } catch (error) {
    console.warn("ts/apps/web/src/revit/observation.tsx: fallback after failure", error);
    // Malformed provenance cannot authorize a follow-up native action.
  }
  if (!requestId?.trim() || resolved?.key !== act.key || !sameOpenFence(resolved.fence, act.fence))
    return {
      kind: "refused",
      code: "NativeReadProvenanceMismatch",
      message:
        "The native response did not confirm the captured document lifetime; nothing was selected or boxed.",
    };
  return { kind: "read", data: await response.json(), document: resolved.key, requestId };
}
