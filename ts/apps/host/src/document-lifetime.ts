import type { DocumentKey } from "@pe/agent-contracts";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { refused } from "@pe/host-internal/command-executor";
import {
  readOriginalProcess,
  type NativeProcess,
  type SdkReceiptReader,
} from "./native-receipts.ts";
import { runSdkBoundary, sdkSession, SdkSession } from "./sdk-session.ts";

/** The session that holds this key, checked against the document kind and the admitted process. */
export async function currentDocument(
  bridge: RevitBridge["Service"],
  target: DocumentKey,
  requiredKind: boolean | "project",
  process?: NativeProcess,
) {
  const session = await runSdkBoundary(SdkSession.resolve(bridge, { documentKey: target })).catch(
    (error: unknown) => {
      throw refused(error instanceof Error ? error.message : String(error));
    },
  );
  const doc = session.state?.openDocuments.find((d) => d.key === target);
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
  target: DocumentKey,
  requiredKind: boolean | "project",
  deps: { sdk?: SdkReceiptReader },
) {
  const session = await runSdkBoundary(sdkSession(bridge, { documentKey: target }, deps.sdk));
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
