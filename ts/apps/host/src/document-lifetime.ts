import { sameOpenFence, type DocumentActTarget, type DocumentKey } from "@pe/agent-contracts";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { refused } from "@pe/host-internal/command-executor";
import {
  readOriginalProcess,
  type NativeProcess,
  type SdkReceiptReader,
} from "./native-receipts.ts";
import { runSdkBoundary, sdkSession, SdkSession } from "./sdk-session.ts";

type DocumentSelection = DocumentKey | (DocumentActTarget & { session?: string });

export async function documentScope(
  bridge: RevitBridge["Service"],
  target: DocumentSelection,
): Promise<
  | { documentKey: DocumentKey }
  | { documentKey: DocumentKey; documentFence: DocumentActTarget["fence"]; bridgeSessionId: string }
> {
  if (typeof target === "string") return { documentKey: target };
  const sockets = await runSdkBoundary(bridge.list);
  const session = sockets.find(
    (socket) =>
      socket.connected &&
      (target.session === undefined || socket.sessionId === target.session) &&
      socket.state?.openDocuments.some(
        (row) => row.key === target.key && !!row.fence && sameOpenFence(row.fence, target.fence),
      ),
  );
  if (!session?.sessionId) throw refused("The admitted document row is absent", "stale-fence");
  return {
    documentKey: target.key,
    documentFence: target.fence,
    bridgeSessionId: session.sessionId,
  };
}

/** The session that holds this key, checked against the document kind and the admitted process. */
export async function currentDocument(
  bridge: RevitBridge["Service"],
  target: DocumentSelection,
  requiredKind: boolean | "project",
  process?: NativeProcess,
) {
  const scope = await documentScope(bridge, target);
  const session = await runSdkBoundary(
    SdkSession.resolve(
      bridge,
      "bridgeSessionId" in scope ? { session: scope.bridgeSessionId } : scope,
    ),
  ).catch((error: unknown) => {
    throw refused(error instanceof Error ? error.message : String(error));
  });
  const doc = session.state?.openDocuments.find((row) =>
    typeof target === "string"
      ? row.key === target
      : row.key === target.key && !!row.fence && sameOpenFence(row.fence, target.fence),
  );
  if (
    !doc ||
    (requiredKind === true && !doc.isFamilyDocument) ||
    (requiredKind === "project" && doc.isFamilyDocument) ||
    (process &&
      (session.processId !== process.pid ||
        session.processStartUtcUnixMs !== Date.parse(process.processStartUtc)))
  )
    throw refused("The exact admitted document lifetime/process is no longer available");
  return session;
}
export async function lifetime(
  bridge: RevitBridge["Service"],
  target: DocumentSelection,
  requiredKind: boolean | "project",
  deps: { sdk?: SdkReceiptReader },
) {
  const session = await runSdkBoundary(
    sdkSession(bridge, await documentScope(bridge, target), deps.sdk),
  );
  await currentDocument(bridge, target, requiredKind);
  if (!session.processId || session.processStartUtcUnixMs == null)
    throw refused("Original process identity unavailable");
  const process = await readOriginalProcess(
    session.processId,
    session.processStartUtcUnixMs,
    deps.sdk,
  );
  return { session: await currentDocument(bridge, target, requiredKind, process), process };
}
