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
  feedDep,
  readingKey,
  receiptsForWork,
  siblingWork,
  workKey,
  workKeySchema,
  type DocumentKey,
  type FeedDep,
  type ReadingRequest,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey, ReadHandle } from "@pe/host-contracts/agent/handle";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import {
  ActionJournal,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  WorkRead,
  type RequestIdentityValue,
} from "@pe/host-core";
import { productFiles } from "../product-executors.generated.ts";
import { defineRead, type RegisteredRead } from "@pe/host-core/reads";
import type { HomeFiles } from "@pe/host-internal/home-files";
import {
  bodyOf,
  leafDeps,
  resolveFirm,
  type Leaf,
  type Read,
  type ReadContext,
} from "@pe/host-internal/read-graph";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import type { RouteWorkspace } from "@pe/runtime";
import { Effect } from "effect";
import { z } from "zod";
import { contentHomesFound } from "../content-roots.ts";
import type { HostDocumentMarks, MarkFrame } from "../document-marks.ts";
import { getHostStatus } from "../local-ops.ts";
import type { hostMachineFace } from "../machine.ts";
import type { DocumentRow } from "../session-inventory.ts";
import { coreProductReads, registeredReads } from "./routes.ts";
import { projectShellTimeline } from "./shell-timeline.ts";
import { hostTimeline, timelineReceipts } from "./work-timeline.ts";

/* ── Resource observer types & composition (replaces deleted resource-adapters.ts) ───────── */

export type ResourceUpdate =
  | {
      readonly kind: "snapshot";
      readonly key: string;
      readonly value: unknown;
      readonly servedAt?: number;
    }
  | { readonly kind: "failure"; readonly key: string; readonly error: string };

export type ResourceObserver = (
  request: ReadingRequest,
  publish: (update: ResourceUpdate) => void,
  after?: number,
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
  return (request, publish, after) => {
    const key = readingKey(request);
    if (request.kind === "work") {
      return workspace.observe(request, request.route, (update) => {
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
    return fallback(request, publish, after);
  };
}

/** Wraps a resource observer with document-mark metadata when a reading targets a document. */
export function markReadings(
  _marks: HostDocumentMarks["Service"],
  _readFrame: (ref: DocumentKey | null, key: string, at?: number) => Promise<MarkFrame | null>,
): (observe: ResourceObserver) => ResourceObserver {
  return (observe) => observe;
}

/** Host-level resource observer over `@pe/host-core` `RevitFleet`, `ActionJournal`, `Machine`, and `Catalog`. */
export function hostResourceObserver(ports: {
  readonly fleet: RevitFleet["Service"];
  readonly journal: ActionJournal["Service"];
  readonly machine: typeof hostMachineFace;
  readonly catalogObserve: (
    request: Extract<ReadingRequest, { kind: "capabilities" }>,
    publish: (update: ResourceUpdate) => void,
  ) => () => void;
  readonly runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  readonly getIdentity?: () => RequestIdentityValue;
}): ResourceObserver {
  const defaultIdentity = (): RequestIdentityValue =>
    ports.getIdentity?.() ?? {
      requestId: "host-resource",
      caller: { kind: "human", via: "local" },
      readOnly: true,
    };
  return (request, publish) => {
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
        void ports
          .runRouteEffect(
            ports.journal
              .read(request.target ? { document: request.target } : {})
              .pipe(Effect.provideService(RequestIdentity, defaultIdentity())),
          )
          .then((rows) => emit(request.work ? receiptsForWork([...rows], request.work) : rows))
          .catch(fail);
        return () => {};
      }
      case "inventory": {
        void ports
          .runRouteEffect(ports.fleet.roster)
          .then((roster) =>
            emit({
              complete: roster.complete,
              sessions: roster.sessions,
              documents: roster.documents.map((d) => ({
                session: d.sessionId,
                key: d.act.key,
                fence: d.act.fence,
                title: d.title,
                isActive: d.isActive,
                isFamilyDocument: d.isFamilyDocument ?? false,
                address: d.address ?? null,
                projectHome: d.projectHome ?? null,
              })),
            }),
          )
          .catch(fail);
        return () => {};
      }
      case "sdk": {
        void ports
          .runRouteEffect(ports.fleet.roster)
          .then((roster) => emit({ sessions: roster.sessions }))
          .catch(fail);
        return () => {};
      }
      default: {
        emit(null);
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
  offer?: unknown;
  readSettingTiers?: (owner: string, pointer?: string | null) => unknown;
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
      stop = observe(request, (update) => {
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
      });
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
 * Build the complete desktop `RegisteredRead[]` array for `hostCoreLayer({ reads })`:
 * 1. All portable `@pe/host-core` `coreProductReads` (`ducts`, `duct-systems`, `fans`, `rooms`).
 * 2. Every remaining desktop/web `Read<I, O>` in `registeredReads` (`host.resource`, `work.timeline`,
 *    `shell.timeline`, `settings.machine`, `families`, `ops`, `page`, `pods`, `controls`, etc.)
 *    bridged onto `@pe/host-core`'s `ReadR` + `FeedDeps`.
 */
export function makeDesktopReadDefinitions(
  runtime: DesktopReadRuntime,
): ReadonlyArray<RegisteredRead<any, any>> {
  const coreKeys = new Set(coreProductReads.map((def) => def.key));
  const adapted: RegisteredRead<any, any>[] = [...coreProductReads];

  for (const [name, definition] of registeredReads.reads) {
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
            const heavyCache = yield* HeavyReadCache;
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

            const evaluateLeaf = async (leafDef: Leaf<unknown, unknown>, rawInput: unknown) => {
              const args = leafDef.input.parse(rawInput);
              await recordDeps(leafDeps(leafDef.dep, args));

              if (leafDef.name === "resource") {
                const req = args as ReadingRequest;
                if (!runtime.observe) {
                  throw new Refused({
                    problem: "read.unavailable",
                    status: 503,
                    message: `Host resource observer is unavailable for '${req.kind}'.`,
                  });
                }
                return runReadEffect(
                  takeResourceSnapshot(runtime.observe, req, runtime.resourceTimeoutMs),
                );
              }

              if (leafDef.name === "document.mark") {
                const docKey = (args as { target?: DocumentKey }).target ?? (args as DocumentKey);
                if (!runtime.marks) return { changedAt: null };
                return runReadEffect(
                  runtime.marks.snapshot(docKey).pipe(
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

              if (leafDef.name === "work.timeline") {
                if (!runtime.workspace || !runtime.journal) {
                  return { undo: null, redo: null, refusal: { undo: null, redo: null } };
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

              if (leafDef.name === "shell.timeline") {
                if (runtime.shellTimeline) return runtime.shellTimeline(args);
                const parsed = args as { document: DocumentKey };
                return projectShellTimeline(parsed.document, [], [], []);
              }

              if (leafDef.name.startsWith("local:")) {
                const opKey = leafDef.name.slice("local:".length);
                if (!runtime.localRead) {
                  throw new Refused({
                    problem: "read.local-unavailable",
                    status: 503,
                    message: `Local read '${opKey}' is unavailable.`,
                  });
                }
                return runtime.localRead(opKey, args, identity);
              }

              if (leafDef.name.startsWith("native:")) {
                const opKey = leafDef.name.slice("native:".length) as CatalogReadKey;
                return runReadEffect(revitRead.native(opKey, args as never));
              }

              if (leafDef.name === "firm") {
                const owner = (args as { owner: string }).owner;
                return runtime.homeFiles
                  ? runReadEffect(runtime.homeFiles.firm(owner))
                  : { refused: "no-shared-root" };
              }

              if (leafDef.name.startsWith("file:")) {
                const fileKey = leafDef.name.slice("file:".length);
                const fileBody = productFiles[fileKey];
                if (!fileBody) {
                  throw new Refused({
                    problem: "read.file-unknown",
                    status: 404,
                    message: `Unknown product host file '${fileKey}'.`,
                  });
                }
                if (!runtime.offer) {
                  throw new Refused({
                    problem: "read.file-unavailable",
                    status: 503,
                    message: `Host file offer is unavailable for '${fileKey}'.`,
                  });
                }
                return fileBody.run(args as never, runtime.offer as never);
              }

              if (leafDef.name.startsWith("home:")) {
                const homeName = leafDef.name.slice("home:".length);
                const pointer = (args as { pointer?: string | null })?.pointer ?? null;
                if (!runtime.homeFiles) return null;
                return runReadEffect(runtime.homeFiles.home(homeName, pointer));
              }

              throw new Refused({
                problem: "read.leaf-unknown",
                status: 501,
                message: `Unsupported read leaf '${leafDef.name}'.`,
              });
            };

            const ctx: ReadContext = {
              read: async (target: any, args: any): Promise<any> => {
                if (isLeaf(target)) return evaluateLeaf(target, args);
                const resolved: Read<unknown, unknown> | undefined = isHandle(target)
                  ? (registeredReads.reads.get(target.key) ?? bodyOf(target))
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
              native: <K extends CatalogReadKey>(key: K, args: any) =>
                runReadEffect(revitRead.native(key, args)),
              files: {
                firm: async (owner, schema, seed) => {
                  await recordDeps([feedDep.settings("firm", owner)]);
                  const file = runtime.homeFiles
                    ? await runReadEffect(runtime.homeFiles.firm(owner))
                    : ({ refused: "no-shared-root" } as const);
                  return resolveFirm(file, schema, seed);
                },
                tiers: async (owner, target) => {
                  // Record all 3 tier deps through core HomeRead; serve desktop SettingTierRead[].
                  await runReadEffect(homeRead.tiers(owner, target).pipe(Effect.ignore));
                  let pointer: string | null | undefined;
                  if (target && runtime.fleet) {
                    const roster = await runReadEffect(runtime.fleet.roster);
                    pointer =
                      roster.documents.find((d) => d.act.key === target)?.projectHome ?? null;
                  }
                  return readSettingTiers(owner, pointer);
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

            void heavyCache;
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
