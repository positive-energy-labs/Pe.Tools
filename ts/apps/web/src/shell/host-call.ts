import { documentKeyOf } from "@pe/agent-contracts";
import { submitAction } from "@pe/mcps/actions";
import { callHostOp, callHostRpc } from "#/host/client";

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

/** One Find's Host door (frame/run-op.ts): reads on `/call`, every other effect journaled. */
export const readOp = (key: string, request: object, documentKey: string | null) =>
  callHostOp(key, request, documentKey ? { documentKey } : {});
export const admitOp = (key: string, input: object, documentKey: string) =>
  submitAction(
    {
      id: crypto.randomUUID(),
      key,
      target: { kind: "document", key: documentKeyOf(documentKey) },
      input: { ...input },
    },
    "",
    30_000,
  );
