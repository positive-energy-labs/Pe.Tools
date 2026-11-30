import { Effect } from "effect";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { documentKeySchema } from "@pe/agent-contracts";
import { rosterRow, type RevitBridge } from "./bridge.ts";

/**
 * The home list a call reads (ADR 0037): the pointer of the document the call targets, as the
 * bridge's open-document snapshot reports it. A call that targets no open document has no project
 * home, and a targeted document with no pointer is `null`.
 */
export const targetHomes = Effect.fnUntraced(function* (
  bridge: Pick<RevitBridge["Service"], "list">,
  scope: HostSessionScope | undefined,
) {
  if (!scope?.documentKey) return {};
  const target = rosterRow(
    (yield* bridge.list).filter(
      (session) =>
        scope.bridgeSessionId === undefined || session.sessionId === scope.bridgeSessionId,
    ),
    documentKeySchema.parse(scope.documentKey),
    scope.documentFence,
  );
  if (!target || (scope.bridgeSessionId && target.sessionId !== scope.bridgeSessionId)) return {};
  return { pointer: target.document.projectHome };
});
