import { documentActTargetSchema } from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { CatalogCommand } from "@pe/host-internal/catalog-command-context";
import { targetHomeDocument } from "@pe/host-internal/target-homes";
import type { createContributionContent } from "./content-catalog.ts";

import { RevitBridge } from "@pe/host-internal/bridge";
import { createCapabilityCatalogSource } from "@pe/product-catalog/node/capabilities";
import type { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import { Effect } from "effect";
import { readBridge } from "./bridge.ts";
import { hostMachineFace } from "./machine.ts";
import { projectRevitCommandRows } from "./revit-command-rows.ts";

import { scopedPageUrl } from "./page-libraries.ts";
import { bindPageCatalog } from "./pages-route.ts";
import { type HostWork } from "./pe-routes.ts";

/** Catalog readings follow the document opening admitted by the bridge. */
export const openHostCatalog = Effect.fn("HostCatalog.open")(function* ({
  hostBaseUrl,
  bridge,
  content,
  hostWork,
  registrationsFactory,
  runRouteEffect,
}: {
  hostBaseUrl: string;
  bridge?: RevitBridge["Service"];
  content: ReturnType<typeof createContributionContent>;
  hostWork?: HostWork;
  registrationsFactory: typeof createRouteRegistrations;
  runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
}) {
  const registrations = hostWork?.registrations ?? registrationsFactory({ hostBaseUrl });
  const catalogDocument = (scope: HostSessionScope) =>
    runRouteEffect(
      targetHomeDocument(
        {
          list: (bridge?.list ?? Effect.succeed([])).pipe(
            Effect.map((sessions) =>
              sessions.filter((session) => {
                const sdk = scope.session;
                return (
                  !sdk ||
                  ("id" in sdk
                    ? sdk.id === session.sdkSessionId
                    : "pid" in sdk
                      ? sdk.pid === session.processId
                      : sdk.session === session.sdkSessionId &&
                        sdk.processIncarnation.pid === session.processId &&
                        sdk.processIncarnation.startedAt === session.processStartUtcUnixMs)
                );
              }),
            ),
          ),
        },
        scope,
      ),
    );
  const scopedBinding = async (scope: HostSessionScope) => {
    const selected = await catalogDocument(scope);
    return (
      selected && {
        pointer: selected.document.projectHome ?? null,
        bridgeSessionId: selected.sessionId,
      }
    );
  };
  const scopedPointer = async (scope: HostSessionScope) => (await scopedBinding(scope))?.pointer;
  const scopedPages = async (scope: HostSessionScope, pointer?: string | null, fresh = false) => {
    const pages = await content.pages(pointer, fresh);
    return pointer
      ? {
          ...pages,
          rows: pages.rows.map((page) =>
            "image" in page.icon
              ? { ...page, icon: { image: scopedPageUrl(page.icon.image, scope.documentKey) } }
              : page,
          ),
        }
      : pages;
  };
  const revitCommands = async (scope: HostSessionScope) => {
    if (!bridge) throw Error("Revit is disconnected.");
    const selected = await catalogDocument(scope);
    if (!selected) throw Error("No active Revit document is available.");
    const { document, sessionId } = selected;
    const unavailable = (reason: string) => ({
      bridgeSessionId: sessionId,
      rows: [],
      status: { state: "unknown" as const, reason },
    });
    const act = document.isActive
      ? documentActTargetSchema.safeParse({ key: document.key, fence: document.fence }).data
      : undefined;
    if (!act) return unavailable("No active Revit document is available.");
    const opening = { ...act, session: sessionId };
    const operation = "revit.read.commands.list";
    try {
      const data = await runRouteEffect(
        readBridge(bridge, opening, operation, {}).pipe(
          Effect.provideService(CatalogCommand, "route:capabilities.find"),
          Effect.map((value) => nativeResponseSchema(operation).parse(value)),
        ),
      );
      return projectRevitCommandRows(data, sessionId);
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  };
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl,
    registrations,
    revitCommands,
    // A catalog read used to start a census pass of its own (`session list --all` plus holdings per
    // session: 1 to 3 s here, far more with a big cloud model) although the poll already ran one.
    machine: () => hostMachineFace.current(),
    content: async () => {
      return content.read();
    },
    pageScope: scopedBinding,
    pages: scopedPages,
    admittedRoutes: () => hostWork?.workspace.admittedRoutes() ?? [],
  });
  // A Page's own event stream carries its document's catalog changes (pe.followCatalog).
  bindPageCatalog(catalog.observe);
  if (bridge)
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        bridge.subscribe((event) => {
          const { kind, sessionId } = event;
          if (kind === "connected" || kind === "disconnected") {
            void catalog.changed({ kind, sessionId });
          } else if (kind === "state-sync") {
            const documentKeys = [
              ...(event.openedDocuments ?? []),
              ...(event.closedDocuments ?? []),
              ...(event.changedDocuments ?? []),
            ];
            if (documentKeys.length || event.docChanged)
              void catalog.changed({
                kind: "documents",
                sessionId,
                documentKeys: documentKeys.length ? documentKeys : undefined,
              });
          } else if (kind === "event" && event.eventName === "document-changed") {
            void catalog.changed({
              kind: "edits",
              sessionId,
              documentKeys: event.changedDocuments ?? event.documents,
            });
          }
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
  return { catalog, registrations, scopedPointer, scopedPages };
});
