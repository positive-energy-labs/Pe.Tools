import { podProducts } from "./pod-index.ts";
import { randomUUID } from "node:crypto";
import { documentActTargetSchema, type DocumentKey } from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  resolveRoster,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  type FleetRoster,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { createCapabilityCatalogSource } from "./catalog/capabilities.ts";
import { Effect, Stream } from "effect";
import type { createContributionContent } from "./content-catalog.ts";
import { MachineOwner } from "./machine.ts";
import { readOpsCatalog } from "./ops-catalog.ts";
import { scopedPageUrl } from "./page-libraries.ts";
import { bindPageCatalog } from "./pages-route.ts";
import { type HostWork } from "./pe-routes.ts";
import { projectRevitCommandRows } from "./revit-command-rows.ts";

export function catalogOpening(roster: FleetRoster, scope: HostSessionScope) {
  if (!scope.documentKey) return;
  const found = resolveRoster(roster, scope, "native");
  if (!(found instanceof Refused) && found.document)
    return { kind: "document" as const, ...found.document.act, session: found.sessionId };
}

export const openHostCatalog = Effect.fn("HostCatalog.open")(function* ({
  readRecents,
  fleet,
  revitRead,
  content,
  hostWork,
  runRouteEffect,
}: {
  readRecents: Effect.Effect<unknown, unknown>;
  fleet: RevitFleet["Service"];
  revitRead: RevitRead["Service"];
  content: ReturnType<typeof createContributionContent>;
  hostWork: HostWork;
  runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
}) {
  const catalogDocument = async (scope: HostSessionScope) => {
    if (!scope.documentKey) return;
    const match = resolveRoster(await runRouteEffect(fleet.roster), scope);
    if (!(match instanceof Refused) && match.document) return match.document;
  };
  const scopedBinding = async (scope: HostSessionScope) => {
    const selected = await catalogDocument(scope);
    return (
      selected && {
        pointer: selected.projectHome ?? null,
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
    const selected = await catalogDocument(scope);
    if (!selected) throw Error("No active Revit document is available.");
    const document = selected;
    const { sessionId } = document;
    const unavailable = (reason: string) => ({
      bridgeSessionId: sessionId,
      rows: [],
      status: { state: "unknown" as const, reason },
    });
    const act = document.isActive
      ? documentActTargetSchema.safeParse({ key: document.act.key, fence: document.act.fence }).data
      : undefined;
    if (!act) return unavailable("No active Revit document is available.");
    const operation = "revit.read.commands.list";
    try {
      const data = await runRouteEffect(
        revitRead
          .native(operation, {
            via: "route:capabilities.find",
            request: {},
            target: { kind: "document", key: act.key, fence: act.fence, session: sessionId },
          })
          .pipe(
            Effect.provide(FeedDepsNoopLayer),
            Effect.provideService(RequestIdentity, {
              requestId: randomUUID(),
              caller: { kind: "human", via: "local" },
              readOnly: true,
            }),
            Effect.map((answer) => nativeResponseSchema(operation).parse(answer.body)),
          ),
      );
      return projectRevitCommandRows(data, sessionId);
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  };
  const catalog = createCapabilityCatalogSource({
    readOps: (scope) =>
      runRouteEffect(
        readOpsCatalog(scope).pipe(
          Effect.provideService(RevitFleet, fleet),
          Effect.provideService(RevitRead, revitRead),
          Effect.provideService(RequestIdentity, {
            requestId: randomUUID(),
            caller: { kind: "anonymous" },
            readOnly: true,
          }),
          Effect.timeout("60 seconds"),
        ),
      ),
    readRecents: () => runRouteEffect(readRecents),
    routes: () => [
      ...hostWork.registrations.map(({ spec }) => spec),
      ...podProducts().map(({ product }) => product.work),
    ],
    revitCommands,
    machine: (yield* MachineOwner).current,
    content: async () => {
      return content.read(500);
    },
    firmStatus: () => content.firmStatus(),
    projectSkills: async () => {
      const pointers = [
        ...new Set(
          (await runRouteEffect(fleet.roster)).documents
            .map((doc) => doc.projectHome)
            .filter((pointer): pointer is string => Boolean(pointer)),
        ),
      ];
      return content.projectSkills(pointers, 500);
    },
    pageScope: scopedBinding,
    pages: scopedPages,
  });
  let current = yield* fleet.roster;
  const observers = new Set<() => void>();
  bindPageCatalog((notify, scope) => {
    if (!scope.documentKey) return catalog.observe(notify, scope);
    let release: (() => void) | undefined;
    let previous: string | undefined;
    const follow = () => {
      const opening = catalogOpening(current, scope);
      const signature = JSON.stringify(opening ?? null);
      if (previous === signature) return;
      previous = signature;
      release?.();
      const changed = !!release;
      release = catalog.observe(
        notify,
        opening
          ? { ...scope, bridgeSessionId: opening.session, documentFence: opening.fence }
          : scope,
      );
      if (changed) notify();
    };
    follow();
    observers.add(follow);
    return () => {
      observers.delete(follow);
      release?.();
    };
  });
  const knownSessions = new Set<string>();
  const knownDocsBySession = new Map<string, Map<DocumentKey, boolean>>();
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, (event) =>
      Effect.sync(() => {
        if (event.type === "session-ended") {
          current = {
            ...current,
            sessions: current.sessions.filter((s) => s.sessionId !== event.sessionId),
          };
          for (const follow of observers) follow();
          knownSessions.delete(event.sessionId);
          knownDocsBySession.delete(event.sessionId);
          void catalog.changed({ kind: "disconnected", sessionId: event.sessionId });
          return;
        }
        if (event.type === "document-changed") {
          void catalog.changed({
            kind: "edits",
            sessionId: event.document.sessionId,
            documentKeys: [event.document.act.key],
          });
          return;
        }
        current = event.roster;
        for (const follow of observers) follow();
        const nextSessions = new Set(event.roster.sessions.map((s) => s.sessionId));
        const nextDocsBySession = new Map<string, Map<DocumentKey, boolean>>();
        for (const doc of event.roster.documents) {
          const docs = nextDocsBySession.get(doc.sessionId) ?? new Map<DocumentKey, boolean>();
          docs.set(doc.act.key, doc.isActive || docs.get(doc.act.key) === true);
          nextDocsBySession.set(doc.sessionId, docs);
        }
        for (const sessionId of nextSessions) {
          if (!knownSessions.has(sessionId)) {
            void catalog.changed({ kind: "connected", sessionId });
          } else {
            const prev = knownDocsBySession.get(sessionId) ?? new Map<DocumentKey, boolean>();
            const next = nextDocsBySession.get(sessionId) ?? new Map<DocumentKey, boolean>();
            const changed = [...new Set([...prev.keys(), ...next.keys()])].filter(
              (key) => prev.get(key) !== next.get(key),
            );
            if (changed.length) {
              void catalog.changed({ kind: "documents", sessionId, documentKeys: changed });
            }
          }
        }
        for (const sessionId of knownSessions) {
          if (!nextSessions.has(sessionId)) {
            void catalog.changed({ kind: "disconnected", sessionId });
          }
        }
        knownSessions.clear();
        for (const id of nextSessions) knownSessions.add(id);
        knownDocsBySession.clear();
        for (const [id, docs] of nextDocsBySession) knownDocsBySession.set(id, docs);
      }),
    ).pipe(Effect.ignore),
  );
  return { catalog, scopedPointer, scopedPages };
});
