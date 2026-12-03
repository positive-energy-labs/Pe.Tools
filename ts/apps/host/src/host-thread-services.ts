import { documentKeySchema } from "@pe/agent-contracts";

import { RevitBridge } from "@pe/host-internal/bridge";
import { matchPeRoute } from "@pe/mcps/product-catalog";
import { Effect } from "effect";
import { ActionJournalService } from "./receipt-services.ts";

import {
  SendInput,
  SessionRef,
  type SessionRow,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { DateTime, Schema } from "effect";
import { callerThread, currentCaller } from "./control.ts";
import type { SessionEnginePort } from "./engine/background.ts";
import { readSessionPage } from "./engine/host.ts";
import { type NavigationSources } from "./navigation.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { exportThread } from "./thread-export.ts";
import { threadHistory } from "./thread-history.ts";
import { openThreadWork } from "./thread-work-context.ts";

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
export function threadServices({
  bridge,
  roster,
  readSession,
  journal,
  telemetry,
  engine,
  threadWork,
  runRouteEffect,
}: {
  bridge?: RevitBridge["Service"];
  roster: () => readonly SessionRow[];
  readSession: (ref: SessionRef) => Promise<SessionView>;
  journal: ActionJournalService["Service"];
  telemetry: ReceiptExporter;
  engine?: Pick<SessionEnginePort, "observeRoster">;
  threadWork: ReturnType<typeof openThreadWork>;
  runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
}) {
  const readHistory = threadHistory({ roster, readSession, journal: telemetry.journal });
  const decodeSession = Schema.decodeUnknownSync(SessionRef);
  const threadRoutes = async (request: Request) => {
    const url = new URL(request.url);
    const route = matchPeRoute(request.method, url.pathname);
    const named = route?.params.id;
    const caller = currentCaller();
    const id = named === "self" ? callerThread(caller) : named;
    if (!id) return Response.json({ error: "A session is required" }, { status: 404 });
    if (route?.id === "thread.items") {
      const view = await readSession(decodeSession(id));
      return Response.json(await readSessionPage(view, url.searchParams.get("before"), journal));
    }
    if (route?.id === "thread.export")
      return exportThread(await readSession(decodeSession(id)), telemetry.journal);
    return new Response(null, { status: 404 });
  };
  const navigationSources: NavigationSources = {
    contexts: () =>
      [...roster()]
        .sort((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt))
        .map(({ ref }) => ({ threadId: ref, context: threadWork.context(ref) })),
    subscribe: (notify) => {
      const releaseMetadata = threadWork.subscribe(notify);
      const releaseRoster = engine?.observeRoster(notify);
      const releaseBridge = bridge?.subscribe(notify);
      return () => {
        releaseMetadata();
        releaseRoster?.();
        releaseBridge?.();
      };
    },
    documents: async () => {
      if (!bridge) throw new Error("No Revit bridge metadata is available");
      const sessions = await runRouteEffect(bridge.list);
      return sessions.flatMap(({ connected, sessionId, state }) =>
        connected && sessionId
          ? (state?.openDocuments ?? []).flatMap((document) => {
              // A roster row without its key names no document a Work or a read can go by.
              const key = documentKeySchema.safeParse(document.key).data;
              return key
                ? [
                    {
                      key,
                      session: sessionId,
                      fence: document.fence ?? null,
                      address: document.address ?? null,
                      projectHome: document.projectHome ?? null,
                    },
                  ]
                : [];
            })
          : [],
      );
    },
  };
  const send = (owner: SessionEnginePort, input: typeof SendInput.Type) =>
    owner.handle.send(input).pipe(
      Effect.tap((result) => {
        const { workLinks } = input.context;
        if (!result.ok || !workLinks?.length) return Effect.void;
        return (bridge?.list ?? Effect.succeed([])).pipe(
          Effect.flatMap((sessions) =>
            Effect.try(() => {
              const documents = sessions.flatMap(({ connected, state }) =>
                connected ? (state?.openDocuments ?? []) : [],
              );
              return threadWork.remember(result.value.session, workLinks, (key) => {
                const titles = new Set(
                  documents.filter((doc) => doc.key === key).map(({ title }) => title),
                );
                return titles.size === 1 ? [...titles][0] : undefined;
              });
            }),
          ),
          Effect.flatMap((kept) =>
            kept === "over-limit"
              ? Effect.logWarning(
                  "Thread Work link not kept: the saved links file is at its 16 MiB limit",
                )
              : Effect.void,
          ),
          Effect.catch((error) => Effect.logWarning("Thread Work link could not be kept", error)),
        );
      }),
    );
  return { readHistory, decodeSession, threadRoutes, navigationSources, send };
}
