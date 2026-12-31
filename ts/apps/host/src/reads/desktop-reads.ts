import { NodeServices } from "@effect/platform-node";
import {
  actionStatusSchema,
  documentKeySchema,
  feedDep,
  readingRequestSchema,
  workKey,
  type FeedDep,
  type DocumentKey,
  type ExecutionTarget,
  type ShellTimeline,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { LocalOpError, localOpHttpStatus } from "@pe/host-internal/local-error";
import { receiptsForWork } from "../host-facts.ts";
import { composeMember, listPods, listRuns, readMember } from "../settings.ts";
import { readPromise } from "./read-promise.ts";

import { designLayers } from "@pe/ducts/host";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import {
  HeavyReadCache,
  Refused,
  RequestIdentity,
  RevitRead,
  type ActionJournal,
  type RequestIdentityValue,
  type ProductFileRead,
  type RevitFleet,
} from "@pe/host-core";
import {
  defineRead,
  readValue,
  recordFeedDep,
  recordFeedDeps,
  type ReadR,
  type RegisteredRead,
} from "@pe/host-core/reads";
import { routeGraphReads } from "../catalog/routes.ts";
import { commandTool } from "@pe/product-catalog/actions";
import { latestTakeoff } from "@pe/rooms/host";
import type { RouteWorkspace } from "@pe/runtime";
import { Clock, Effect, Option, Stream } from "effect";
import { z } from "zod";
import { familiesReads } from "./families.ts";
import { controlsReads } from "./controls.ts";
import { pageReads } from "./page.ts";
import { podsReads } from "./pods.ts";
import { settingsReads } from "./settings.ts";
import { contentHomesFound } from "../content-roots.ts";
import { makeFamiliesHeavyStore } from "../heavy-read-stores.ts";
import { operationRows } from "../ops-catalog.ts";
import type { openHostCatalog } from "../host-catalog.ts";
import type { MachineOwner } from "../machine.ts";
import { getHostStatus, listBridgeSessions } from "../local-ops.ts";
import { readThreadWork } from "../navigation.ts";
import type { openShellState } from "../places.ts";
import { productReads } from "../product-executors.generated.ts";
import { readSchedule } from "../schedule-actions.ts";
import type { openThreadPointers } from "../thread-pointers.ts";
import { shellActivityRead, type activityReader } from "./shell-activity.ts";
import { shellTimelineRead } from "./shell-timeline.ts";
import { readHoldings } from "../holdings-reading.ts";
import type { RunReceipt } from "../runs/runner.ts";
import { workTimelineRead, type hostTimeline } from "./work-timeline.ts";

type ResourceRequest = z.output<typeof readingRequestSchema>;
export type Resource = (request: ResourceRequest) => Effect.Effect<unknown, Refused, ReadR>;
export interface DesktopReadRuntime {
  pageSources?: Pick<
    Effect.Success<ReturnType<typeof openHostCatalog>>,
    "scopedPointer" | "scopedPages"
  >;
  shellActivity?: ReturnType<typeof activityReader>;
  importSyncs?: () => Promise<void>;
  resource?: Resource;
  resourceTimeoutMs?: number;
  productFile?: typeof ProductFileRead.Service;
  workspace?: RouteWorkspace;
  timeline?: ReturnType<typeof hostTimeline>;
  operation?: (
    args: z.output<typeof operationReadInput>,
    identity: RequestIdentityValue,
  ) => Effect.Effect<
    {
      readonly value: unknown;
      readonly target?: ExecutionTarget;
      readonly revision?: number | undefined;
    },
    Refused
  >;
  fleet?: RevitFleet["Service"];
  runsForDocuments?: (documents: ReadonlySet<string>) => Promise<readonly RunReceipt[]>;
  shellTimeline?: (
    args: unknown,
    identified: boolean,
  ) => Promise<{ readonly view: ShellTimeline; readonly documents: ReadonlyArray<DocumentKey> }>;
}
export const OPERATION_READ = "operation";
const operationReadInput = z.strictObject({
  key: z.string().min(1),
  request: z.unknown().optional(),
  document: documentKeySchema.optional(),
});
const workDeps = (work: WorkKey): FeedDep[] => [
  feedDep.work(workKey(work)),
  ...(work.binding === "document" ? [feedDep.document(work.target)] : []),
];
function resourceDeps(request: z.output<typeof readingRequestSchema>): readonly FeedDep[] {
  switch (request.kind) {
    case "machine":
    case "sdk":
    case "host-status":
    case "capabilities":
      return [feedDep.machine];
    case "ops-catalog":
      return [feedDep.machine, ...(request.document ? [feedDep.document(request.document)] : [])];
    case "inventory":
      return [feedDep.inventory];
    case "shell":
    case "world":
    case "thread-work":
    case "thread-pointers":
      return [feedDep.shell];
    case "work": {
      const { kind: _kind, admission: _admission, ...scope } = request;
      return [feedDep.work(workKey(scope))];
    }
    case "work-acks":
      return [feedDep.work(workKey(request.work))];
    case "families-reading":
      return [
        feedDep.capture("families-reading", workKey(request.work)),
        ...workDeps(request.work),
      ];
    case "family-readings":
      return [feedDep.capture("family", workKey(request.work)), ...workDeps(request.work)];
    case "families-matrix":
      return [feedDep.capture("families-matrix", request.target), feedDep.document(request.target)];
    case "field-options":
      return [feedDep.document(request.target)];
    case "schedule-reading":
      return [request.target ? feedDep.document(request.target) : feedDep.machine];
    case "receipts":
      return [request.target ? feedDep.receipts(request.target) : feedDep.shell];
  }
}

type ResourceSources = {
  machine: MachineOwner["Service"];
  recents: Effect.Effect<unknown, unknown>;
  fleet: RevitFleet["Service"];
  journal: ActionJournal["Service"];
  shell: ReturnType<typeof openShellState>;
  workspace: RouteWorkspace;
  openDocuments: () => Promise<unknown>;
  catalog: Effect.Success<ReturnType<typeof openHostCatalog>>["catalog"];
  pointers: Pick<ReturnType<typeof openThreadPointers>, "snapshot">;
};
const MACHINE_CENSUS_WAIT = "2 seconds";
export const readResource = Effect.fn("Desktop.resource")(function* (
  request: ResourceRequest,
  source: ResourceSources,
): Effect.fn.Return<unknown, Refused, ReadR> {
  const { fleet, workspace, journal, shell } = source;
  switch (request.kind) {
    case "shell":
      return shell.full();
    case "machine": {
      yield* Effect.gen(function* () {
        for (let census; (census = shell.machineArrives()); ) yield* Effect.promise(() => census!);
      }).pipe(Effect.timeoutOption(MACHINE_CENSUS_WAIT));
      const { outcome } = shell.read().Machine;
      if (outcome.kind === "success") return outcome.value;
      return yield* new Refused({
        next: { kind: "again" },
        problem: shell.machineArrives() ? "read.unfinished" : "read.resource",
        status: 502,
        message: outcome.error,
      });
    }
    case "sdk":
      if (request.read === "holdings")
        return readHoldings(yield* source.machine.withFreshHoldings(request.key), request);
      if (request.read === "recents")
        return yield* source.recents.pipe(
          Effect.mapError(
            (error) =>
              new Refused({
                next: { kind: "again" },
                problem: "sdk.recents",
                status: 502,
                message: error instanceof Error ? error.message : String(error),
              }),
          ),
        );
      return yield* new Refused({
        next: { kind: "again" },
        problem: "read.unserved",
        status: 400,
        message: `The page cannot read SDK '${request.read}' here`,
      });
    case "capabilities":
      return request.changesOnly
        ? 1
        : yield* readPromise(() =>
            source.catalog.read(
              {
                ...(request.session ? { bridgeSessionId: request.session } : {}),
                ...(request.doc ? { documentKey: request.doc } : {}),
              },
              false,
            ),
          );
    case "host-status": {
      const roster = yield* fleet.roster;
      return yield* getHostStatus(
        {
          connected: roster.sessions.length > 0,
          runtimeMatch: roster.complete ? "verified" : "unknown",
        },
        undefined,
        null,
        contentHomesFound(),
      );
    }
    case "ops-catalog":
      return { operations: operationRows(hostOpCatalog) };
    case "inventory":
      return yield* listBridgeSessions(fleet.roster, source.machine);
    case "work": {
      const { kind: _kind, admission: _admission, ...work } = request;
      return yield* readPromise(() => workspace.read(work, work.route));
    }
    case "work-acks":
      return (
        (yield* readPromise(() => workspace.view(request.work, request.work.route)))?.history
          ?.acks ?? []
      );
    case "thread-work":
      return yield* readPromise(() => readThreadWork(workspace, source.openDocuments));
    case "thread-pointers":
      return source.pointers.snapshot(request.thread);
    case "receipts": {
      const rows = yield* journal.read({
        ...(request.target ? { document: request.target } : {}),
        ...(request.id ? { id: request.id } : {}),
        ...(request.scope?.target?.kind === "document"
          ? { document: request.scope.target.key }
          : {}),
      });
      const work = request.work ?? request.scope?.key;
      const scoped = work ? receiptsForWork([...rows], work) : rows;
      const filtered = request.tool
        ? scoped.filter((row) => commandTool(row.key)?.name === request.tool)
        : scoped;
      return (request.id || work) && request.detail !== "status"
        ? filtered
        : actionStatusSchema.array().parse(filtered);
    }
    case "families-reading":
    case "family-readings":
    case "families-matrix": {
      const cache = makeFamiliesHeavyStore(yield* HeavyReadCache);
      if (request.kind === "families-reading")
        return yield* readPromise(() => cache.latestFamilies(request.work));
      if (request.kind === "family-readings")
        return yield* readPromise(() => cache.familyReadings(request.work));
      const obs = yield* readPromise(() =>
        cache.latestFamilies({ binding: "document", route: "families", target: request.target }),
      );
      return {
        revision: obs?.id ?? "",
        state: obs ? "ready" : "idle",
        version: obs?.completedAt ?? null,
        target: request.target,
        session: null,
      };
    }
    case "field-options": {
      const { body } = yield* (yield* RevitRead).native("revit.catalog.field-options", {
        via: null,
        request: { key: request.key, context: request.context },
        target: { kind: "document", key: request.target },
      });
      return body.descriptor?.requiredRuntimeMode === "LiveDocument"
        ? { ...body, target: request.target }
        : body;
    }
    case "schedule-reading": {
      const cache = yield* HeavyReadCache;
      return yield* readSchedule(
        {
          key: `schedule.grid.${request.subject}`,
          input:
            request.subject === "work" || request.subject === "history"
              ? { workspaceId: request.id }
              : request.subject === "saved"
                ? { id: request.id }
                : {},
          target: request.target,
        },
        cache,
        fleet,
      );
    }
    case "world": {
      const event = yield* Stream.runHead(fleet.events);
      if (Option.isNone(event))
        return yield* new Refused({
          next: { kind: "again" },
          problem: "read.resource",
          status: 502,
          message: "Fleet event stream closed",
        });
      return { ...event.value, atMs: yield* Clock.currentTimeMillis };
    }
  }
});

export function makeDesktopReadDefinitions(
  runtime: DesktopReadRuntime,
): ReadonlyArray<RegisteredRead<any, any>> {
  const resource = defineRead({
    key: "host.resource",
    input: readingRequestSchema,
    run: Effect.fn("Host.resource")(function* (args) {
      yield* recordFeedDeps(resourceDeps(args));
      if (!runtime.resource)
        return yield* new Refused({
          next: { kind: "again" },
          problem: "read.unavailable",
          status: 503,
          message: "Host resource is unavailable",
        });
      return yield* runtime.resource(args).pipe(
        Effect.timeoutOrElse({
          duration: runtime.resourceTimeoutMs ?? 30_000,
          orElse: () =>
            Effect.fail(
              new Refused({
                next: { kind: "again" },
                problem: "read.timeout",
                status: 504,
                message: `Timed out reading '${args.kind}'`,
              }),
            ),
        }),
      );
    }),
  });
  const operation = defineRead({
    key: OPERATION_READ,
    input: operationReadInput,
    run: Effect.fn("Host.operation")(function* (args) {
      if (args.document) yield* recordFeedDep(feedDep.document(args.document));
      if (!runtime.operation)
        return yield* new Refused({
          next: { kind: "again" },
          problem: "read.unavailable",
          status: 503,
          message: "Operations are not served yet",
        });
      return yield* runtime.operation(args, yield* RequestIdentity);
    }),
  });
  const resourceValue = (request: ResourceRequest) => readValue(resource, request);
  const readPodHome = <A, E>(
    effect: Effect.Effect<A, E, import("effect").Layer.Success<typeof NodeServices.layer>>,
  ) =>
    recordFeedDep(feedDep.home("pods")).pipe(
      Effect.andThen(effect),
      Effect.provide(NodeServices.layer),
      Effect.mapError(
        (error) =>
          new Refused({
            next: { kind: "again" },
            problem: "pods.read",
            status: localOpHttpStatus(error),
            message:
              error instanceof LocalOpError || error instanceof Error
                ? error.message
                : String(error),
          }),
      ),
    );
  return [
    ...productReads,
    ...routeGraphReads,
    designLayers,
    latestTakeoff,
    resource,
    operation,
    workTimelineRead(runtime),
    shellTimelineRead(runtime),
    shellActivityRead(runtime),
    ...familiesReads(resourceValue),
    ...controlsReads(resourceValue),
    ...pageReads(runtime),
    ...podsReads({
      list: () => readPodHome(listPods()),
      member: (ref) => readPodHome(readMember(ref)),
      compose: (ref) => readPodHome(composeMember(ref)),
      runs: (args) => readPodHome(listRuns(args)),
    }),
    ...settingsReads((document) =>
      runtime.fleet
        ? runtime.fleet.roster.pipe(
            Effect.map(
              ({ documents }) =>
                documents.find((open) => open.act.key === document)?.projectHome ?? null,
            ),
          )
        : Effect.succeed(null),
    ),
  ];
}
