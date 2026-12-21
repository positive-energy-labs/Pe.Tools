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
  type RanOn,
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
  references?: readonly RevitElementReference[];
};

export function observationOf(read: {
  document: DocumentKey | null;
  ranOn: RanOn | null | undefined;
  stale?: boolean;
}): RevitObservationScope | null {
  const { document, ranOn } = read;
  if (!ranOn || read.stale) return null;
  if (ranOn.kind !== "live")
    return { document, source: ranOn.kind === "fixture" ? "fixture" : "saved" };
  const act = documentActTargetSchema.safeParse("document" in ranOn ? ranOn.document : null).data;
  if (act && act.key !== document) return null;
  return { document, source: "native", ...(act ? { act } : {}) };
}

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

export async function readFamilyPlacements(
  request: OpRequestOf<"revit.resolve.family-instances">,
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
