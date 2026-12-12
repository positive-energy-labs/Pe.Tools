/**
 * Desktop ReadDoor bridge & resource observer over `@pe/host-core` (ADR 0072, P-025/P-037).
 *
 * Adapts all desktop/web `read-graph` definitions (`host.resource`, `work.timeline`,
 * `shell.timeline`, `settings.machine`, `families`, `ops`, `page`, `pods`, `controls`, plus any
 * product read not yet in `coreProductReads`) into `@pe/host-core` `RegisteredRead`s so EVERY
 * `POST /pe/reads/value` request serves through ONE `@pe/host-core` `ReadDoor` (flight dedupe,
 * fiber-scoped `FeedDeps`, `FactClock` drift fencing, and `?at=` `CheckpointHistory`).
 */
import {
  actionStatusSchema,
  bindWork,
  documentKeySchema,
  feedDep,
  readingKey,
  receiptsForWork,
  siblingWork,
  workKey,
  workKeySchema,
  type DocumentKey,
  type FeedDep,
  type NativeArgs,
  type ReadingRequest,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey, PublicReadKey, ReadHandle } from "@pe/host-contracts/agent/handle";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { commandTool } from "@pe/product-catalog/actions";
import {
  ActionJournal,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  sha256Hex,
  WorkRead,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
import { productFiles } from "../product-executors.generated.ts";
import { defineRead, FeedDepsNoopLayer, type RegisteredRead } from "@pe/host-core/reads";
import { RESOURCE_LEAF_NAME } from "@pe/host-internal/builtin-read-handles";
import type { HomeFiles } from "@pe/host-internal/home-files";
import {
  DOOR_LEAF_NAMES,
  LEAF_PREFIXES,
  bodyOf,
  firmOwner,
  leafDeps,
  nativeArgs,
  resolveFirm,
  settingsFile,
  type DoorLeafName,
  type Leaf,
  type Read,
  type ReadContext,
} from "@pe/host-internal/read-graph";
import { WORK_SCOPE_LEAF_NAME, workBinding } from "@pe/host-internal/reads/work";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import type { RouteWorkspace } from "@pe/runtime";
import { Effect, Stream } from "effect";
import { z } from "zod";
import type { PictureCaptures } from "../captures-route.ts";
import { contentHomesFound, contentRootsReady } from "../content-roots.ts";
import type { HostDocumentMarks, MarkFrame } from "../document-marks.ts";
import { makeFamiliesHeavyStore } from "../heavy-read-stores.ts";
import { getHostStatus, listBridgeSessions } from "../local-ops.ts";
import type { hostMachineFace } from "../machine.ts";
import { projectNativeOutput } from "../native-output.ts";
import { readWorkCensus } from "../navigation.ts";
import type { openShellState } from "../places.ts";
import { readSchedule } from "../schedule-actions.ts";
import type { DocumentRow } from "../session-inventory.ts";
import { coreProductReads, registeredReads } from "./routes.ts";
import { projectShellTimeline, SHELL_TIMELINE_LEAF_NAME } from "./shell-timeline.ts";
import { hostTimeline, timelineReceipts, WORK_TIMELINE_LEAF_NAME } from "./work-timeline.ts";

/* ── Resource observer types & composition (replaces deleted resource-adapters.ts) ───────── */

export type ResourceUpdate =
  | {
      readonly kind: "snapshot";
      readonly key: string;
      readonly value: unknown;
      readonly servedAt?: number;
      readonly changed?: boolean;
    }
  | { readonly kind: "failure"; readonly key: string; readonly error: string };

export type ResourceObserver = (
  request: ReadingRequest,
  publish: (update: ResourceUpdate) => void,
  after?: number,
  identity?: RequestIdentityValue,
) => () => void;

export const resourceSnapshot = (
  key: string,
  value: unknown,
  servedAt?: number,
): ResourceUpdate => ({
  kind: "snapshot",
  key,
  value,
  ...(servedAt === undefined ? {} : { servedAt }),
});

/** Route-Work resource observer merged with a host-level resource fallback. */
export function observeResources(
  workspace: RouteWorkspace,
  fallback: ResourceObserver,
): ResourceObserver {
  return (request, publish, after, identity) => {
    const key = readingKey(request);
    if (request.kind === "work") {
      const { kind: _kind, admission: _admission, ...scope } = request;
      return workspace.observe(scope, request.route, (update) => {
        if ("value" in update) {
          publish(resourceSnapshot(key, update.value));
        } else {
          publish({ kind: "failure", key, error: update.error });
        }
      });
    }
    if (request.kind === "work-acks") {
      const readAcks = () => {
        void workspace
          .viewUncaptured(request.work, request.work.route)
          .then((view) => publish(resourceSnapshot(key, view?.history?.acks ?? [])))
          .catch((error) =>
            publish({
              kind: "failure",
              key,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      };
      readAcks();
      return workspace.subscribeUncaptured(readAcks);
    }
    return fallback(request, publish, after, identity);
  };
}

const readingDocumentOf = (request: ReadingRequest): DocumentKey | null => {
  if (request.kind === "schedule-reading" || request.kind === "families-matrix") {
    return request.target ?? null;
  }
  if (request.kind === "family-readings") {
    return "target" in request.work ? request.work.target : null;
  }
  if (request.kind === "field-options") {
    return request.target;
  }
  return null;
};

const takenAtIn = (value: unknown): number | null => {
  const record = value as
    | {
        doc?: { takenAt?: unknown } | null;
        capturedAt?: unknown;
        takenAt?: unknown;
        snapshot?: { takenAt?: unknown };
        reading?: { observedAt?: unknown };
      }
    | null
    | undefined;
  const iso =
    record?.doc?.takenAt ??
    record?.capturedAt ??
    record?.snapshot?.takenAt ??
    record?.reading?.observedAt ??
    record?.takenAt;
  const at = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? null : at;
};

const documentKeyInValue = (value: unknown): DocumentKey | null =>
  documentKeySchema.safeParse((value as { target?: unknown } | null)?.target).data ?? null;

/**
 * Wraps a resource observer with document-mark metadata when a reading targets a document (P-069).
 * Compares captured marks with the observation's source time before publication and updates
 * `changed` when `marks.subscribe` notifies of later document edits.
 */
export function markReadings(
  marks: HostDocumentMarks["Service"],
  readFrame: (ref: DocumentKey | null, key: string, at?: number) => Promise<MarkFrame | null>,
): (observe: ResourceObserver) => ResourceObserver {
  return (observe) => (request, publish, after, identity) => {
    let closed = false;
    let release = () => {};
    let unwatch = () => {};
    let bound = readingDocumentOf(request);
    let latest: Extract<ResourceUpdate, { kind: "snapshot" }> | null = null;
    let servedAt: number | undefined;
    let emittedChanged: boolean | undefined;
    let queued = 0;
    let tail = Promise.resolve();

    const end = () => {
      if (closed) return;
      closed = true;
      const stopSource = release;
      const stopMarks = unwatch;
      release = () => {};
      unwatch = () => {};
      stopSource();
      stopMarks();
    };

    const fail = (error: unknown) => {
      if (closed) return;
      publish({
        kind: "failure",
        key: readingKey(request),
        error: error instanceof Error ? error.message : String(error),
      });
      end();
    };

    const enqueue = (frame: ResourceUpdate, update = false) => {
      if (closed) return;
      if (!update && frame.kind === "snapshot") latest = frame;
      if (++queued > 64) {
        fail(new Error("Mark-frame capture backlog exceeded its bound"));
        return;
      }
      tail = tail
        .then(async () => {
          if (closed) return;
          if (frame.kind !== "snapshot") {
            publish(frame);
            return;
          }
          bound ??= documentKeyInValue(frame.value);
          const consumed = await readFrame(
            bound,
            readingKey(request),
            update ? servedAt : (takenAtIn(frame.value) ?? undefined),
          );
          if (closed) return;
          if (!consumed) {
            publish(frame);
            return;
          }
          if (!update) servedAt = consumed.servedAt;
          const changed =
            (consumed.marks.observedSince ?? 0) > consumed.servedAt ||
            (consumed.marks.changedAt ?? 0) > consumed.servedAt;
          if (update && changed === emittedChanged) return;
          emittedChanged = changed;
          publish({ ...frame, servedAt: consumed.servedAt, changed });
        })
        .catch(fail)
        .finally(() => {
          queued--;
        });
    };

    unwatch = marks.subscribe(() => {
      if (latest && bound) enqueue(latest, true);
    });
    try {
      release = observe(request, (frame) => enqueue(frame, false), after, identity);
    } catch (error) {
      fail(error);
    }
    if (closed) end();
    return end;
  };
}

/** Host-level resource observer over `@pe/host-core` `RevitFleet`, `ActionJournal`, `HeavyReadCache`, `Machine`, and `Catalog`. */
export function hostResourceObserver(ports: {
  readonly fleet: RevitFleet["Service"];
  readonly revitRead?: RevitRead["Service"];
  readonly journal: ActionJournal["Service"];
  readonly cache?: HeavyReadCache["Service"];
  readonly shell?: ReturnType<typeof openShellState>;
  readonly workspace?: RouteWorkspace;
  readonly machine: typeof hostMachineFace;
  readonly catalogObserve: (
    request: Extract<ReadingRequest, { kind: "capabilities" }>,
    publish: (update: ResourceUpdate) => void,
  ) => () => void;
  readonly runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
}): ResourceObserver {
  const familiesStore = ports.cache ? makeFamiliesHeavyStore(ports.cache) : undefined;
  return (request, publish, _after, identity) => {
    const key = readingKey(request);
    const emit = (value: unknown) => publish(resourceSnapshot(key, value));
    const fail = (error: unknown) =>
      publish({
        kind: "failure",
        key,
        error: error instanceof Error ? error.message : String(error),
      });

    switch (request.kind) {
      case "machine":
        return ports.machine.observe((value: unknown) => emit(value));
      case "capabilities":
        return ports.catalogObserve(request, publish);
      case "host-status": {
        void ports
          .runRouteEffect(
            Effect.gen(function* () {
              const roster = yield* ports.fleet.roster;
              return yield* getHostStatus(
                {
                  connected: roster.sessions.length > 0,
                  runtimeMatch: roster.complete ? "verified" : "unknown",
                },
                undefined,
                null,
                contentHomesFound(),
              );
            }),
          )
          .then(emit, fail);
        return () => {};
      }
      case "ops-catalog": {
        emit({ operations: hostOpCatalog });
        return () => {};
      }
      case "receipts": {
        if (!identity) {
          fail(new Error("Request identity is required to read receipts"));
          return () => {};
        }
        const query = {
          ...(request.target ? { document: request.target } : {}),
          ...(request.id ? { id: request.id } : {}),
          ...(request.scope?.target?.kind === "document"
            ? { document: request.scope.target.key }
            : {}),
        };
        void ports
          .runRouteEffect(
            ports.journal.read(query).pipe(Effect.provideService(RequestIdentity, identity)),
          )
          .then((rows) => {
            let filtered = request.work
              ? receiptsForWork([...rows], request.work)
              : request.scope
                ? receiptsForWork([...rows], request.scope.key)
                : [...rows];
            if (request.tool) {
              filtered = filtered.filter((row) => commandTool(row.key)?.name === request.tool);
            }
            const projected =
              (request.id || request.work || request.scope) && request.detail !== "status"
                ? filtered
                : actionStatusSchema.array().parse(filtered);
            emit(projected);
          })
          .catch(fail);
        return () => {};
      }
      case "inventory": {
        void ports.runRouteEffect(listBridgeSessions(ports.fleet.roster)).then(emit).catch(fail);
        return () => {};
      }
      case "sdk": {
        void ports
          .runRouteEffect(ports.fleet.roster)
          .then((roster) => emit({ sessions: roster.sessions }))
          .catch(fail);
        return () => {};
      }
      case "shell": {
        if (!ports.shell) {
          fail(new Error("Shell state is unavailable"));
          return () => {};
        }
        emit(ports.shell.read());
        return ports.shell.subscribe(() => emit(ports.shell!.read()));
      }
      case "thread-work": {
        if (!ports.workspace) {
          emit({ works: [] });
          return () => {};
        }
        const readCensus = () => {
          void readWorkCensus(ports.workspace!).then(emit, fail);
        };
        readCensus();
        return ports.workspace.subscribeUncaptured(readCensus);
      }
      case "families-reading": {
        if (!familiesStore) {
          fail(new Error("Heavy read cache is unavailable"));
          return () => {};
        }
        void familiesStore.latestFamilies(request.work).then(emit, fail);
        return () => {};
      }
      case "family-readings": {
        if (!familiesStore) {
          fail(new Error("Heavy read cache is unavailable"));
          return () => {};
        }
        void familiesStore.familyReadings(request.work).then(emit, fail);
        return () => {};
      }
      case "families-matrix": {
        if (!familiesStore) {
          fail(new Error("Heavy read cache is unavailable"));
          return () => {};
        }
        const scope = { binding: "document", route: "families", target: request.target } as const;
        void familiesStore
          .latestFamilies(scope)
          .then((obs) =>
            emit(
              obs
                ? {
                    revision: obs.id,
                    state: "ready",
                    version: obs.completedAt,
                    target: request.target,
                    session: null,
                  }
                : {
                    revision: "",
                    state: "idle",
                    version: null,
                    target: request.target,
                    session: null,
                  },
            ),
          )
          .catch(fail);
        return () => {};
      }
      case "field-options": {
        if (!ports.revitRead) {
          fail(new Error("RevitRead is unavailable"));
          return () => {};
        }
        if (!identity) {
          fail(new Error("Request identity is required to read field options"));
          return () => {};
        }
        void ports
          .runRouteEffect(
            ports.revitRead
              .native("revit.catalog.field-options", {
                via: null,
                request: { key: request.key, context: request.context },
                target: { kind: "document", key: request.target },
              })
              .pipe(
                Effect.provide(FeedDepsNoopLayer),
                Effect.provideService(RequestIdentity, identity),
              ),
          )
          .then((answer) => {
            const value = answer.body as { descriptor?: { requiredRuntimeMode?: string } };
            emit(
              value?.descriptor?.requiredRuntimeMode === "LiveDocument"
                ? { ...value, target: request.target }
                : value,
            );
          }, fail);
        return () => {};
      }
      case "schedule-reading": {
        if (!ports.cache) {
          fail(new Error("Heavy read cache is unavailable"));
          return () => {};
        }
        void ports
          .runRouteEffect(ports.fleet.roster)
          .then((roster) => {
            const doc = request.target
              ? roster.documents.find((d) => d.act.key === request.target)
              : undefined;
            const target = doc ? { ...doc.act, session: doc.sessionId } : undefined;
            return readSchedule(
              {
                key: `schedule.grid.${request.subject}`,
                input:
                  request.subject === "work" || request.subject === "history"
                    ? { workspaceId: request.id }
                    : request.subject === "saved"
                      ? { id: request.id }
                      : {},
                target,
              },
              ports.cache!,
              ports.fleet,
            );
          })
          .then(emit, fail);
        return () => {};
      }
      case "world": {
        let stopped = false;
        void ports.runRouteEffect(
          Stream.runForEach(ports.fleet.events, (event) =>
            stopped ? Effect.interrupt : Effect.sync(() => emit({ ...event, atMs: Date.now() })),
          ).pipe(Effect.ignore),
        );
        return () => {
          stopped = true;
        };
      }
      default: {
        fail(new Error(`Resource '${(request as { kind: string }).kind}' is unavailable`));
        return () => {};
      }
    }
  };
}

/* ── Desktop ReadDoor runtime bridge (late-bound per host instance, zero module globals) ─── */

export interface DesktopReadRuntime {
  observe?: ResourceObserver;
  resourceTimeoutMs?: number;
  workspace?: RouteWorkspace;
  journal?: ActionJournal["Service"];
  fleet?: RevitFleet["Service"];
  marks?: HostDocumentMarks["Service"];
  homeFiles?: HomeFiles["Service"];
  pictures?: PictureCaptures;
  inProc?: InProcDoor;
  offer?: unknown;
  readSettingTiers?: typeof readSettingTiers;
  openDocuments?: () => Promise<readonly DocumentRow[]>;
  localRead?: (key: string, args: unknown, identity: RequestIdentityValue) => Promise<unknown>;
  shellTimeline?: (args: unknown) => Promise<unknown>;
}

const RESOURCE_TIMEOUT_MS = 30_000;

/** Take one snapshot from a `ResourceObserver` with the 30 s `504 read.timeout` bound (P-038b). */
function takeResourceSnapshot(
  observe: ResourceObserver,
  request: ReadingRequest,
  timeoutMs = RESOURCE_TIMEOUT_MS,
  identity?: RequestIdentityValue,
): Effect.Effect<unknown, Refused> {
  return Effect.callback<unknown, Refused>((resume) => {
    let settled = false;
    let stop: (() => void) | undefined;
    const finish = (effect: Effect.Effect<unknown, Refused>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop?.();
      resume(effect);
    };
    const timer = setTimeout(() => {
      finish(
        Effect.fail(
          new Refused({
            problem: "read.timeout",
            status: 504,
            message: `Timed out waiting for host resource '${request.kind}'.`,
          }),
        ),
      );
    }, timeoutMs);
    try {
      stop = observe(
        request,
        (update) => {
          if (update.kind === "snapshot") {
            finish(Effect.succeed(update.value));
          } else {
            finish(
              Effect.fail(
                new Refused({
                  problem: "read.resource",
                  status: 502,
                  message: update.error,
                }),
              ),
            );
          }
        },
        undefined,
        identity,
      );
    } catch (error) {
      finish(
        Effect.fail(
          new Refused({
            problem: "read.resource",
            status: 502,
            message: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    }
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        stop?.();
      }
    });
  });
}

const ownerWork = (scope: unknown, owner: string): WorkKey => {
  const key = workKeySchema.parse(scope);
  return key.binding === "file" && key.route === owner ? key : siblingWork(key, owner);
};

const isLeaf = (candidate: unknown): candidate is Leaf<unknown, unknown> =>
  typeof candidate === "object" && candidate !== null && "dep" in candidate && "name" in candidate;

const isHandle = (candidate: unknown): candidate is ReadHandle<string, unknown, unknown> =>
  typeof candidate === "object" &&
  candidate !== null &&
  "key" in candidate &&
  !("run" in candidate);

/**
 * Every canonical exact leaf name produced across `@pe/host-internal` and `@pe/host` (D-004).
 * Keyed by the imported producer constants so a misspelling or a newly added leaf fails compile.
 */
type ExactDesktopLeafName =
  | DoorLeafName
  | typeof RESOURCE_LEAF_NAME
  | typeof WORK_TIMELINE_LEAF_NAME
  | typeof SHELL_TIMELINE_LEAF_NAME
  | typeof WORK_SCOPE_LEAF_NAME;

const EXACT_DESKTOP_LEAVES: Readonly<Record<ExactDesktopLeafName, true>> = {
  [RESOURCE_LEAF_NAME]: true,
  [DOOR_LEAF_NAMES.documentMark]: true,
  [DOOR_LEAF_NAMES.captureFile]: true,
  [DOOR_LEAF_NAMES.native]: true,
  [DOOR_LEAF_NAMES.firmFile]: true,
  [DOOR_LEAF_NAMES.settingsFile]: true,
  [WORK_TIMELINE_LEAF_NAME]: true,
  [SHELL_TIMELINE_LEAF_NAME]: true,
  [WORK_SCOPE_LEAF_NAME]: true,
};

const isExactDesktopLeaf = (name: string): name is ExactDesktopLeafName =>
  Object.hasOwn(EXACT_DESKTOP_LEAVES, name);

type ClassifiedDesktopLeaf =
  | { readonly kind: ExactDesktopLeafName }
  | { readonly kind: "local"; readonly opKey: string }
  | { readonly kind: "product-file"; readonly fileKey: string }
  | { readonly kind: "home"; readonly homeName: string };

function classifyDesktopLeaf(name: string): ClassifiedDesktopLeaf | null {
  // Exact canonical leaves (`file:firm`, `file:settings`, `file:capture`, etc.) match before generic prefixes.
  if (isExactDesktopLeaf(name)) return { kind: name };
  if (name.startsWith(LEAF_PREFIXES.local)) {
    return { kind: "local", opKey: name.slice(LEAF_PREFIXES.local.length) };
  }
  if (name.startsWith(LEAF_PREFIXES.file)) {
    return { kind: "product-file", fileKey: name.slice(LEAF_PREFIXES.file.length) };
  }
  if (name.startsWith(LEAF_PREFIXES.home)) {
    return { kind: "home", homeName: name.slice(LEAF_PREFIXES.home.length) };
  }
  return null;
}

const assertExhaustiveLeaf = (unhandled: never): never => {
  throw new Refused({
    problem: "read.leaf-unknown",
    status: 501,
    message: `Unsupported read leaf '${String(unhandled)}'.`,
  });
};

/**
 * Build the complete desktop `RegisteredRead[]` array for `hostCoreLayer({ reads })`:
 * 1. All portable `@pe/host-core` `coreProductReads` (`ducts`, `duct-systems`, `fans`, `rooms`).
 * 2. Every remaining desktop/web `Read<I, O>` in `registeredReads` (`host.resource`, `work.timeline`,
 *    `shell.timeline`, `settings.machine`, `families`, `ops`, `page`, `pods`, `controls`, etc.)
 *    bridged onto `@pe/host-core`'s `ReadR` + `FeedDeps`.
 */
export function makeDesktopReadDefinitions(
  runtime: DesktopReadRuntime,
  extraReads?: ReadonlyMap<string, Read<any, any>>,
): ReadonlyArray<RegisteredRead<any, any>> {
  const coreKeys = new Set(coreProductReads.map((def) => def.key));
  const adapted: RegisteredRead<any, any>[] = [...coreProductReads];
  const desktopReads: Array<[string, Read<any, any>]> = [...registeredReads.reads];
  if (extraReads) {
    for (const entry of extraReads) desktopReads.push(entry);
  }

  for (const [name, definition] of desktopReads) {
    if (coreKeys.has(name)) continue;
    adapted.push(
      defineRead({
        key: name,
        input: definition.input,
        run: (parsedArgs) =>
          Effect.gen(function* () {
            const revitRead = yield* RevitRead;
            const workRead = yield* WorkRead;
            const homeRead = yield* HomeRead;
            const feedDeps = yield* FeedDeps;
            const identity = yield* RequestIdentity;

            // Build a fiber-scoped Effect runner bound to this exact ReadR + RequestIdentity.
            const readCtx = yield* Effect.context<
              RevitRead | WorkRead | HomeRead | HeavyReadCache | FeedDeps | RequestIdentity
            >();
            const runReadEffect = <A, E>(
              eff: Effect.Effect<
                A,
                E,
                RevitRead | WorkRead | HomeRead | HeavyReadCache | FeedDeps | RequestIdentity
              >,
              // effect-edge: island, phase 5
            ) => Effect.runPromise(eff.pipe(Effect.provideContext(readCtx)));

            const recordDeps = (deps: readonly FeedDep[]) =>
              runReadEffect(Effect.forEach(deps, (dep) => feedDeps.record(dep), { discard: true }));

            const resolveProjectHome = async (
              target: DocumentKey | null,
            ): Promise<string | null> => {
              if (!target || !runtime.fleet) return null;
              const roster = await runReadEffect(runtime.fleet.roster);
              return roster.documents.find((d) => d.act.key === target)?.projectHome ?? null;
            };

            const evaluateLeaf = async (leafDef: Leaf<unknown, unknown>, rawInput: unknown) => {
              const args = leafDef.input.parse(rawInput);
              await recordDeps(leafDeps(leafDef.dep, args));

              const classified = classifyDesktopLeaf(leafDef.name);
              if (!classified) {
                throw new Refused({
                  problem: "read.leaf-unknown",
                  status: 501,
                  message: `Unsupported read leaf '${leafDef.name}'.`,
                });
              }

              switch (classified.kind) {
                case RESOURCE_LEAF_NAME: {
                  const req = args as ReadingRequest;
                  if (!runtime.observe) {
                    throw new Refused({
                      problem: "read.unavailable",
                      status: 503,
                      message: `Host resource observer is unavailable for '${req.kind}'.`,
                    });
                  }
                  return runReadEffect(
                    takeResourceSnapshot(runtime.observe, req, runtime.resourceTimeoutMs, identity),
                  );
                }

                case DOOR_LEAF_NAMES.documentMark: {
                  const docKey = documentKeySchema.parse(args);
                  if (!runtime.marks) {
                    return { observedSince: 0, changedAt: null, generation: 0 };
                  }
                  await runtime.marks.settled?.();
                  return runReadEffect(
                    runtime.marks.snapshot(docKey).pipe(
                      Effect.map((snap) => ({
                        observedSince: snap.observedSince ?? 0,
                        changedAt: snap.changedAt,
                        generation: snap.generation ?? 0,
                      })),
                      Effect.mapError(
                        (error) =>
                          new Refused({
                            problem: "read.marks",
                            status: 502,
                            message: error instanceof Error ? error.message : String(error),
                          }),
                      ),
                    ),
                  );
                }

                case WORK_TIMELINE_LEAF_NAME: {
                  if (!runtime.workspace || !runtime.journal) {
                    return {
                      rows: [],
                      undo: null,
                      redo: null,
                      refusal: { undo: null, redo: null },
                    };
                  }
                  const receipts = () => runReadEffect(timelineReceipts(runtime.journal!));
                  const docs = runtime.openDocuments ?? (async () => []);
                  const parsed = args as {
                    works: readonly WorkKey[];
                    document?: WorkKey;
                    by?: "human" | "pea" | null;
                  };
                  return hostTimeline(runtime.workspace, receipts, docs).read(
                    parsed.works,
                    parsed.by ?? "human",
                    parsed.document,
                  );
                }

                case SHELL_TIMELINE_LEAF_NAME: {
                  if (runtime.shellTimeline) return runtime.shellTimeline(args);
                  const parsed = args as { document: DocumentKey };
                  return projectShellTimeline(parsed.document, [], [], []);
                }

                case WORK_SCOPE_LEAF_NAME: {
                  const { route, target } = workBinding.input.parse(args);
                  const ref =
                    target === undefined
                      ? null
                      : typeof target === "string"
                        ? target
                        : target.kind === "document"
                          ? target.key
                          : null;
                  if (!ref) return null;
                  if (runtime.fleet) {
                    const roster = await runReadEffect(runtime.fleet.roster);
                    const matched = roster.documents.find((entry) => entry.act.key === ref);
                    if (matched) return bindWork(route, matched.act.key);
                  }
                  return bindWork(route, ref);
                }

                case DOOR_LEAF_NAMES.native: {
                  const parsed = nativeArgs.parse(args);
                  const { key: opKey, ...nativeInput } = parsed;
                  const answer = await runReadEffect(
                    // The browser's `native(key)` handle names no derived command: `via: null`,
                    // so Revit's `OpCallGate` refuses an `Internal == true` key here, as on `/call`.
                    revitRead.native(opKey as CatalogReadKey, {
                      ...(nativeInput as NativeArgs<CatalogReadKey>),
                      via: null,
                    }),
                  );
                  if (!runtime.pictures) return answer;
                  const body = await runReadEffect(
                    projectNativeOutput(
                      runtime.pictures,
                      opKey,
                      answer.body,
                      nativeInput.request,
                      nativeInput.target.kind === "document"
                        ? { documentKey: nativeInput.target.key }
                        : {},
                      identity.caller,
                    ),
                  );
                  return { ...answer, body };
                }

                case DOOR_LEAF_NAMES.firmFile: {
                  const owner = firmOwner.parse(args);
                  await contentRootsReady();
                  return runtime.homeFiles
                    ? runReadEffect(runtime.homeFiles.firm(owner))
                    : { refused: "no-shared-root" };
                }

                case DOOR_LEAF_NAMES.settingsFile: {
                  const { owner, target } = settingsFile.input.parse(args);
                  await runReadEffect(homeRead.tiers(owner, target).pipe(Effect.ignore));
                  const pointer = await resolveProjectHome(target);
                  return (runtime.readSettingTiers ?? readSettingTiers)(owner, pointer);
                }

                case DOOR_LEAF_NAMES.captureFile: {
                  const sha = String(args);
                  if (!/^[0-9a-f]{64}$/.test(sha)) {
                    throw new Refused({
                      problem: "capture.invalid",
                      status: 400,
                      message: "Invalid capture hash.",
                    });
                  }
                  if (!runtime.pictures) {
                    throw new Refused({
                      problem: "capture.unavailable",
                      status: 503,
                      message: "Picture capture store is unavailable.",
                    });
                  }
                  const bytes = await runtime.pictures.blob(sha);
                  if (!bytes || sha256Hex(bytes) !== sha) {
                    throw new Refused({
                      problem: "capture.missing",
                      status: 404,
                      message: `Capture ${sha} has no valid retained PNG`,
                    });
                  }
                  return sha;
                }

                case "local": {
                  if (!runtime.localRead) {
                    throw new Refused({
                      problem: "read.local-unavailable",
                      status: 503,
                      message: `Local read '${classified.opKey}' is unavailable.`,
                    });
                  }
                  return runtime.localRead(classified.opKey, args, identity);
                }

                case "product-file": {
                  const fileBody = productFiles[classified.fileKey];
                  if (!fileBody) {
                    throw new Refused({
                      problem: "read.file-unknown",
                      status: 404,
                      message: `Unknown product host file '${classified.fileKey}'.`,
                    });
                  }
                  if (!runtime.offer) {
                    throw new Refused({
                      problem: "read.file-unavailable",
                      status: 503,
                      message: `Host file offer is unavailable for '${classified.fileKey}'.`,
                    });
                  }
                  return fileBody.run(args as never, runtime.offer as never);
                }

                case "home": {
                  const target = documentKeySchema.nullable().parse(args);
                  const pointer = await resolveProjectHome(target);
                  await contentRootsReady(pointer);
                  if (!runtime.homeFiles) return null;
                  return runReadEffect(runtime.homeFiles.home(classified.homeName, pointer));
                }

                default:
                  return assertExhaustiveLeaf(classified);
              }
            };

            const ctx: ReadContext = {
              read: async (target: any, args: any): Promise<any> => {
                if (isLeaf(target)) return evaluateLeaf(target, args);
                const resolved: Read<unknown, unknown> | undefined = isHandle(target)
                  ? (registeredReads.reads.get(target.key) ??
                    extraReads?.get(target.key) ??
                    bodyOf(target))
                  : (target as Read<unknown, unknown>);
                if (!resolved) {
                  throw new Refused({
                    problem: "read.not-found",
                    status: 404,
                    message: `Read '${isHandle(target) ? target.key : String(target)}' is not registered.`,
                  });
                }
                const parsed = resolved.input.parse(args);
                const out = await resolved.run(ctx, parsed);
                return resolved.output.parse(out);
              },
              work: async (owner, scope) => {
                const key = ownerWork(scope, owner);
                // Always read through core WorkRead so canonical `work:<addr>` dep is recorded.
                const stored = await runReadEffect(workRead.get(key));
                if (runtime.workspace) {
                  const view = await runtime.workspace.viewUncaptured(key, owner);
                  if (view) return view;
                }
                return stored.doc;
              },
              // Route and Pod reads carry no derived-command provenance, so they reach only
              // public Reads; an `Internal == true` one does not compile here (D-015).
              native: <K extends PublicReadKey>(key: K, args: NativeArgs<K>) =>
                runReadEffect(revitRead.native(key, { ...args, via: null })),
              files: {
                firm: async (owner, schema, seed) => {
                  await recordDeps([feedDep.settings("firm", owner)]);
                  const file = runtime.homeFiles
                    ? await runReadEffect(runtime.homeFiles.firm(owner))
                    : ({ refused: "no-shared-root" } as const);
                  return resolveFirm(file, schema, seed);
                },
                tiers: async (owner, target) => {
                  // Record canonical tier deps (matching `HostFacts` settings invalidation) AND core HomeRead deps.
                  await recordDeps([
                    feedDep.settings("user", owner),
                    feedDep.settings("firm", owner),
                    feedDep.settings("project", owner),
                  ]);
                  await runReadEffect(homeRead.tiers(owner, target).pipe(Effect.ignore));
                  const pointer = await resolveProjectHome(target);
                  return (runtime.readSettingTiers ?? readSettingTiers)(owner, pointer);
                },
              },
              collect: async (keys, options) => {
                const out: any[] = [];
                for (let i = 0; i < keys.length; i += Math.max(1, options.batch)) {
                  const slice = keys.slice(i, i + Math.max(1, options.batch));
                  const val = await ctx.read(options.read as any, options.args(slice));
                  out.push(val);
                }
                return out;
              },
              compute: (schema, inputs, pure) => schema.parse(pure(inputs)),
            };

            return yield* Effect.tryPromise({
              try: async () => {
                const result = await definition.run(ctx, parsedArgs);
                return definition.output.parse(result);
              },
              catch: (error) =>
                error instanceof Refused
                  ? error
                  : new Refused({
                      problem: "read.failed",
                      status:
                        typeof error === "object" &&
                        error !== null &&
                        "status" in error &&
                        typeof (error as { status?: unknown }).status === "number"
                          ? (error as { status: number }).status
                          : 500,
                      message: error instanceof Error ? error.message : String(error),
                    }),
            });
          }),
      }),
    );
  }

  return adapted;
}
