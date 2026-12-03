import type { OpKey, OpCallArgs, OpResponseOf } from "@pe/host-contracts/operation-types";
import { callHostRpc } from "#/host/client";

/** A call bound to a resolved ExecutionTarget. */
export type HostCaller = <K extends OpKey>(
  operation: K,
  ...args: OpCallArgs<K, never>
) => Promise<OpResponseOf<K>>;

export function compareElementDigests(
  documentKey: string,
  paths: { before: string; after: string },
  signal: AbortSignal,
) {
  return callHostRpc(
    "revit.detail.element-digest-diff",
    { before: { path: paths.before }, after: { path: paths.after } },
    { documentKey, signal },
  );
}
