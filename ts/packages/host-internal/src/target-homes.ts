import { Effect } from "effect";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type { RevitBridge } from "./bridge.ts";

/**
 * The home list a call reads (ADR 0037): the pointer of the document the call targets, as the
 * bridge's open-document snapshot reports it. A call that targets no open document has no project
 * home, and a targeted document with no pointer is `null`.
 */
export const targetHomes = Effect.fnUntraced(function* (
  bridge: Pick<RevitBridge["Service"], "list">,
  scope: HostSessionScope | undefined,
) {
  if (!scope?.documentKey && !scope?.openDocumentId) return {};
  const sessions = yield* bridge.list;
  if (scope.documentKey) {
    const [target, duplicate] = sessions
      .filter((session) => session.connected)
      .flatMap((session) =>
        (session.state?.openDocuments ?? [])
          .filter((document) => document.key === scope.documentKey)
          .map((document) => ({ document, sessionId: session.sessionId })),
      );
    if (
      !target ||
      duplicate ||
      (scope.bridgeSessionId && target.sessionId !== scope.bridgeSessionId) ||
      (scope.openDocumentId && target.document.openId !== scope.openDocumentId)
    )
      return {};
    return { pointer: target.document.projectHome };
  }
  const target = sessions
    .filter((session) => !scope.bridgeSessionId || session.sessionId === scope.bridgeSessionId)
    .flatMap((session) => session.state?.openDocuments ?? [])
    .find((document) => document.openId === scope.openDocumentId);
  return target ? { pointer: target.projectHome } : {};
});
