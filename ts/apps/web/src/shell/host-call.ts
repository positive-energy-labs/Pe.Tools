import { callHostRpc } from "#/host/client";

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
