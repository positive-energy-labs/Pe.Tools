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
  // A document key must be unique across connected sessions, even with a session in scope.
  const sessionFilter = scope.documentKey ? undefined : scope.bridgeSessionId;
  const [target, duplicate] = sessions
    .filter(
      (session) => session.connected && (!sessionFilter || session.sessionId === sessionFilter),
    )
    .flatMap((session) =>
      (session.state?.openDocuments ?? [])
        .filter((document) =>
          scope.documentKey
            ? document.key === scope.documentKey
            : document.openId === scope.openDocumentId,
        )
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
});
