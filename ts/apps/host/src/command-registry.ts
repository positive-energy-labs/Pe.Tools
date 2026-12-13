import type { FamiliesReader } from "@pe/families-host";
import { NodeFileSystem, NodeHttpClient, NodeServices } from "@effect/platform-node";
import {
  catalogWorkSpecs,
  FEED_PATH,
  workKey as workKeyOf,
  workHandleSchema,
  type ActionAdmission,
  type ActionReceipt,
  type ActionStep,
  type DocumentActTarget,
  type ExecutionTarget,
  type WriteBoundaryBinding,
} from "@pe/host-contracts/agent";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import {
  ActionJournal,
  defineCommand,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  HomesService,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  WorkRead,
  type Command as CoreCommand,
  type CommandRetirementPlan,
  type HeldActionKind,
  type Sha256,
  type StepRunner,
  type Writer,
} from "@pe/host-core";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import { CatalogCommand } from "@pe/host-internal/catalog-command-context";
import {
  bindingStep,
  CommandRejected,
  refused,
  StepFailure,
  type CommandContext,
  type CommandExecutor,
  type CommandFleet,
  type CommandRegistry,
  type HostOffer,
  type HostOffers,
  type RecordedOutcome,
} from "@pe/host-internal/product";
import { commands } from "@pe/product-catalog/actions";
import { isPeRouteId, linkedCatalog, matchPeRoute, peRoutes } from "@pe/product-catalog/catalog";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { Context, Effect, Layer, Scope, Stream, type FileSystem } from "effect";
import type { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { resolve as absolutePath } from "node:path";
import { commandCatalogAxes } from "@pe/host-contracts/agent/command-axes";
import { bootstrapExecutor } from "./bootstrap.ts";
import { catalogWorkExecutors } from "./catalog-work-actions.ts";
import type { RouteWorkspace } from "@pe/runtime";
import type { DocumentMarks } from "./document-marks.ts";
import { operationDefinition, readsOnly, requireEligibleCaller } from "./gateway-catalog.ts";
import { commandLeafRefusal, fleetLifetime } from "./fleet-helpers.ts";
import type { PictureCaptureStore } from "./captures-route.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import type { HomesServices } from "./home-apply.ts";
import { gatewayExecutor, type GatewayLocal } from "./gateway-actions.ts";
import { instancesExecutors, type InstancesActionDependencies } from "./instances-actions.ts";
import { productPagesRoots } from "./page-libraries.ts";
import { pagePublicationExecutor } from "./page-publication.ts";
import { pageLibrary } from "./pages-route.ts";
import {
  type PodDependencies,
  sealPodSpec,
  sourceRunDirectory,
  writeCaptureRun,
} from "./pod-command-helpers.ts";
import { podsExecutors } from "./pods-actions.ts";
import {
  familyCommandsFor,
  productExecutors,
  productLocal,
} from "./product-executors.generated.ts";
import { readMember, writeMemberWithEvidence, type PodContext } from "./settings.ts";
import { LocalOpError } from "@pe/host-internal/local-error";
import { nativeStep } from "@pe/host-internal/product";
import { productRefusal, stepResult } from "@pe/host-internal/product-command";
import { settingsFileExecutors } from "./settings-file-work.ts";
import { findingsExecutors } from "./slots/findings.ts";
import { sheetExecutors } from "./slots/sheet.ts";
import { workStartExecutor } from "./work-start.ts";
import { workIntentBoundary, workWriteBoundary } from "./work-write-boundary.ts";

type HostDoorKind = "Reading" | "Act" | "Command" | "File";

const routeKinds: Readonly<Partial<Record<keyof typeof peRoutes, HostDoorKind>>> = {
  "actions.admit": "Command",
  "blobs.put": "File",
  "operation.call": "Command",
  "page.call": "Command",
  "page.act": "Command",
  "page.publish": "Command",
};

const readEffect = (route: (typeof peRoutes)[keyof typeof peRoutes]) =>
  route.catalog.effect === "Read" || route.catalog.effect === "TransactRead";

function sealPeDoor(id: keyof typeof peRoutes, expected?: HostDoorKind) {
  const route = peRoutes[id];
  const entry = linkedCatalog().entries.get(`route:${id}`);
  if (!entry) throw Error(`Unsealed host route: ${id}`);
  const linkedRead = entry.effect === "Read" || entry.effect === "TransactRead";
  const kind =
    routeKinds[id] ?? (route.format === "asset" ? "File" : linkedRead ? "Reading" : "Act");
  expected ??= kind;
  const isRead = readEffect(route);
  if (kind !== "File" && ((kind === "Reading") !== isRead || (expected === "Reading") !== isRead)) {
    const article = expected === "Act" ? "an" : "a";
    throw Error(`Host route '${id}' declares ${route.catalog.effect} for ${article} ${expected}`);
  }
  if (kind !== expected)
    throw Error(`Host route '${id}' declares a ${kind}, expected a ${expected}`);
  return { id, ...route, kind };
}

/** Resolve a mount against the generated contract before the router can serve it. */
export function hostDoor(id: string, kind: HostDoorKind) {
  if (!isPeRouteId(id)) throw Error(`Undeclared host route '${id}'`);
  return sealPeDoor(id, kind);
}

function localMounts() {
  return [
    { method: "GET", path: FEED_PATH, kind: "Reading" },
    { method: "GET", path: "/pe/history", kind: "Reading" },
    { method: "POST", path: "/pe/history", kind: "Act" },
    { method: "GET", path: "/families/readings", kind: "Reading" },
    { method: "*", path: "/family/readings", kind: "Reading" },
    { method: "POST", path: "/schedules/readings", kind: "Reading" },
    { method: "*", path: "/pages/*", kind: "File" },
    { method: "GET", path: "/captures/*", kind: "File" },
    { method: "GET", path: "/captures/:asset", kind: "File" },
    { method: "POST", path: "/captures/revit-window", kind: "Reading" },
    { method: "GET", path: "/pe/pod-icons/*", kind: "File" },
    { method: "GET", path: "/pe/revit-command-icons/:asset", kind: "File" },
    { method: "GET", path: "/instances/readings", kind: "Reading" },
    { method: "GET", path: "/schemas/settings/*", kind: "Reading" },
    { method: "GET", path: hostProcessIdentity.healthPath, kind: "Reading" },
    { method: "GET", path: "/host/install", kind: "Reading" },
    { method: "GET", path: "/*", kind: "Reading" },
    { method: "*", path: "/*", kind: "Reading" },
    { method: "*", path: "/*", kind: "File", surface: "recorded-spa" },
    { method: "*", path: "/schemas/settings/*", kind: "Reading" },
    { method: "*", path: "/host/install", kind: "Reading" },
    { method: "GET", path: "/host/update", kind: "Reading" },
    { method: "POST", path: "/host/update/automatic", kind: "Act" },
    { method: "POST", path: "/host/update", kind: "Command" },
    { method: "POST", path: hostProcessIdentity.shutdownPath, kind: "Act" },
    { method: "POST", path: "/admin/window", kind: "Act" },
    { method: "POST", path: "/api/revit/receipts", kind: "Act" },
    { method: "GET", path: "/ops", kind: "Reading" },
    { method: "GET", path: "/find", kind: "Reading" },
    { method: "*", path: "/pe/mcp", kind: "Command" },
    { method: "GET", path: "/pe/bridge", kind: "Reading" },
    { method: "*", path: "/demo/instances/*", kind: "Act" },
  ] as const;
}

function peMountId(method: string, path: string) {
  const match = matchPeRoute(method, path);
  if (match?.route.path !== path) throw Error(`Undeclared host route: ${method} ${path}`);
  return match.id;
}

/** A mixed-owner mount uses the linked catalog's lifetime when it doesn't name its own. */
export function requirePeMount(method: string, path: string, expected?: HostDoorKind) {
  return sealPeDoor(peMountId(method, path), expected);
}

export function requireHostMount(
  method: Parameters<HttpRouter.HttpRouter["add"]>[0],
  path: Parameters<HttpRouter.HttpRouter["add"]>[1],
  expected: HostDoorKind,
  surface?: "recorded-spa",
) {
  if (!expected) throw Error(`Host route ${method} ${path} needs a mount kind`);
  const local = localMounts().find(
    (route) =>
      route.method === method &&
      route.path === path &&
      ("surface" in route ? route.surface : undefined) === surface,
  );
  if (!local) {
    if (surface) throw Error(`Undeclared host route: ${surface} ${method} ${path}`);
    return { ...requirePeMount(method, path, expected), address: [method, path] as const };
  }
  if (local.kind !== expected) {
    const article = local.kind === "Act" ? "an" : "a";
    throw Error(
      `Host route ${method} ${path} declares ${article} ${local.kind}, expected ${expected}`,
    );
  }
  return { method, path, kind: local.kind, address: [method, path] as const };
}

export { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";

export const operationDeclaration = (key: string) => linkedCatalog().entries.get(key)?.call;

type CommandDependencies = PodDependencies &
  Pick<HostOffers, "rhvac"> & { nativeRead: RevitRead["Service"] } & InstancesActionDependencies & {
    families?: FamiliesReader["Service"];
    homes: HomesService["Service"];
    pictures: PictureCaptureStore["Service"];
    workspace: RouteWorkspace;
    marks: DocumentMarks;
    homesServices: Context.Context<HomesServices>;
  };

/** The offer as this host's own executors take it: `HeavyReadCache`, kept captures, roots, and files. */
export interface Offer extends HostOffer {
  readonly cache: HeavyReadCache["Service"];
}

/** Composed once for this exact runtime. Invocation-local facts live only in bind/prepare. */
function desktopExecutors(
  fleet: CommandFleet,
  offer: Offer,
  deps: CommandDependencies,
  local: GatewayLocal,
  origin: () => string,
  productKeys: ReadonlySet<string>,
): CommandRegistry {
  const implementations: Record<string, CommandExecutor> = {
    "work.start": workStartExecutor(deps.workspace, deps.config),
    "page.publish": pagePublicationExecutor(productPagesRoots, origin, pageLibrary, {
      config: deps.config,
      homesServices: deps.homesServices,
    }),
  };
  for (const group of [
    podsExecutors(fleet, deps),
    instancesExecutors(deps),
    sheetExecutors(fleet, deps),
    catalogWorkExecutors(fleet, deps.marks),
    findingsExecutors(deps.workspace, fleet, deps.config),
    settingsFileExecutors(fleet, {
      homeRead: deps.homeRead,
      homes: deps.homes,
      homesServices: deps.homesServices,
    }),
  ]) {
    for (const [key, factory] of Object.entries(group)) {
      if (Object.hasOwn(implementations, key)) throw Error(`Command '${key}' has two executors`);
      implementations[key] = factory;
    }
  }
  const complete = (entry: CommandExecutor, key: string): CommandExecutor => {
    return {
      ...entry,
      run: (context, execution) => {
        const { target, input } = context.admission;
        const run =
          readsOnly(key, input) && target.kind === "document" && !("fence" in target)
            ? Effect.fail(refused("The document target lacks an exact key and fence", "missing"))
            : entry.run(context, execution);
        return run.pipe(Effect.provideService(CatalogCommand, key));
      },
    };
  };
  const ownExecutors = new Set(Object.keys(implementations));
  for (const [key, definition] of Object.entries(commands)) {
    const boundary: WriteBoundaryBinding | undefined =
      "writeBoundary" in definition ? definition.writeBoundary : undefined;
    if (boundary?.phase !== "preview" || implementations[key] || productKeys.has(key)) continue;
    const write = implementations[boundary.key];
    if (!write) throw Error(`Preview ${key} has no write executor ${boundary.key}`);
    implementations[key] = { ...write, definition };
  }
  for (const [key, entry] of Object.entries(implementations)) {
    if (!Object.hasOwn(commands, key) && !isPeRouteId(key) && !isAnyOperationKey(key))
      throw Error(`Undeclared host command '${key}'`);
    const modelWrite =
      commandCatalogAxes[key as keyof typeof commandCatalogAxes]?.effect === "ModelWrite";
    if (modelWrite && !entry.seal)
      throw Error(`ModelWrite ${key} requires a producer-owned seal projection`);
    const boundary =
      typeof entry.definition !== "function" && "writeBoundary" in entry.definition
        ? (entry.definition.writeBoundary as WriteBoundaryBinding)
        : undefined;
    if (modelWrite && boundary?.phase !== "apply")
      throw Error(
        `ModelWrite ${key} has no typed apply writeBoundary; build it with workWriteCommands`,
      );
    const intent = "workIntent" in (typeof entry.definition === "function" ? {} : entry.definition);
    if (modelWrite !== (boundary?.phase === "apply"))
      throw Error(`${key}: the seal follows the axis; only ModelWrite has a write boundary`);
    const wrapped =
      !boundary && intent
        ? workIntentBoundary(entry, fleet, deps)
        : boundary
          ? workWriteBoundary(
              entry,
              fleet,
              deps,
              catalogWorkSpecs[boundary.route as keyof typeof catalogWorkSpecs],
              ownExecutors.has(key) &&
                boundary.phase === "preview" &&
                !boundary.synthesized &&
                !entry.sealOnly,
            )
          : entry;
    if (modelWrite && wrapped.boundary !== "work")
      throw Error(`ModelWrite ${key} is not behind the Work write boundary`);
    implementations[key] = complete(wrapped, key);
  }
  for (const key of Object.keys(commands))
    if (!implementations[key] && !productKeys.has(key))
      throw Error(`Semantic command '${key}' has no executor`);
  return (key) => {
    const declared = Object.hasOwn(implementations, key) ? implementations[key] : undefined;
    if (declared) return declared;
    if (!isAnyOperationKey(key)) throw Error(`Undeclared host command '${key}'`);
    const executor = gatewayExecutor(key, fleet, local, deps.pictures, {
      config: deps.config,
      homeRead: deps.homeRead,
      homesServices: deps.homesServices,
    });
    if (!linkedCatalog().entries.get(key)?.internal)
      return (implementations[key] = complete(executor, key));
    const refusal = commandLeafRefusal(key, undefined);
    return complete(
      refusal
        ? {
            ...executor,
            definition: () => {
              throw refused(refusal, "capability.not-actionable");
            },
          }
        : executor,
      key,
    );
  };
}

function toRefused(error: unknown): Refused {
  if (error instanceof Refused) return error;
  if (error instanceof CommandRejected) {
    const problem =
      error.refusal.kind === "domain"
        ? error.refusal.code
        : error.refusal.kind === "held"
          ? "action.held"
          : `action.${error.refusal.kind}`;
    return new Refused({ problem, status: error.status, message: error.message });
  }
  if (error instanceof LocalOpError)
    return productRefusal(error.message, "operation.local", error.statusCode ?? 500);
  if (error instanceof StepFailure) {
    return new Refused({
      problem: `step.${error.outcome}`,
      status: error.status,
      message: error.message,
    });
  }
  return new Refused({
    problem: "command.failed",
    status: 500,
    message: error instanceof Error ? error.message : String(error),
  });
}

interface BoundExecutorPlan {
  readonly context: CommandContext;
  readonly prepared: unknown;
  readonly by: Writer;
  /** Each Work the command selected, at the revision it consumed: the most it may retire. */
  readonly retire: ReadonlyArray<CommandRetirementPlan>;
}

const attemptHostLayer = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici);

/**
 * Fiber-scoped `ActionJournal` `StepRunner` provided by `toCoreCommand.run` so every native
 * `fleet.dispatch` inside a desktop command routes through `stepRunner.native(...)` (single wire
 * dispatch, real `op_attempt` rows stamped before send, live `RevitFleet.cancel` on Stop/Cancel,
 * and automatic `afterWrite` `CheckpointHistory` — D-006).
 */
const ActiveStepRunner = Context.Reference<StepRunner | undefined>("pe/ActiveStepRunner", {
  defaultValue: () => undefined,
});

/**
 * Wrap `RevitFleet` so native dispatches executed inside a `toCoreCommand.run` fiber flow through
 * the active `ActionJournal` `StepRunner` instead of bypassing `op_attempt` persistence.
 */
function withJournaledDispatch(fleet: RevitFleet["Service"]): RevitFleet["Service"] {
  return {
    ...fleet,
    dispatch: (attempt) =>
      Effect.gen(function* () {
        const runner = yield* ActiveStepRunner;
        if (!runner) return yield* fleet.dispatch(attempt);
        return yield* runner
          .native({
            key: attempt.key,
            sessionId: attempt.sessionId,
            target: attempt.target,
            body: attempt.body,
            requestId: attempt.requestId,
            ...(attempt.via !== null ? { via: attempt.via } : {}),
          })
          .pipe(
            Effect.catch((refusal) =>
              Effect.succeed({
                outcome:
                  refusal.problem === "action.cancelled" || refusal.problem === "run.stopped"
                    ? ({ kind: "cancelled", notDispatched: true } as const)
                    : ({ kind: "refused", message: refusal.message } as const),
                ranOn: null,
                evidence: null,
              }),
            ),
          );
      }),
  };
}

/**
 * Adapt any registered `CommandExecutor` onto `@pe/host-core`'s typed `Command<Record<string, unknown>, P>`
 * so `ActionJournal.execute(...)` owns claims, single-use receipts, held acts, step settlement, and
 * conditional Work retirement without double-wrapping `admission` inside `receipt.input` (D-003).
 */
function toCoreCommand(
  executor: CommandExecutor,
  key: string,
  options: {
    readonly journal: ActionJournal["Service"];
    readonly workspace: RouteWorkspace;
    readonly homesServices: Context.Context<HomesServices>;
  },
): CoreCommand<Record<string, unknown>, BoundExecutorPlan> {
  return {
    key,
    bind: (input, { by, admissionId, target }) =>
      Effect.gen(function* () {
        const admission: ActionAdmission = {
          id: admissionId,
          key,
          target: target ?? { kind: "host" },
          input,
        };
        // The journal lists newest first; a command reads its receipts oldest first, so the latest
        // plan is `findLast`/`at(-1)` (a second plan on one document otherwise reads the first).
        const receipts = (yield* options.journal
          .read({})
          .pipe(Effect.provideService(RequestIdentity, by))).toReversed();
        const consumed: CommandContext["consumed"] = [];
        const retire: CommandRetirementPlan[] = [];
        const workspace = options.workspace;
        // Every Work write the command makes is authored by its own admitted `Writer` (P-088).
        const workPort: CommandContext["work"] = {
          read: async (workKey, route) => workspace.read(workKey, route),
          view: async (workKey, route) => workspace.view(workKey, route),
          publish: async (workKey, route, patches, expectedRevision) =>
            workspace.publish(workKey, route, by, patches, expectedRevision, admissionId),
          write: async (workKey, route, write) => workspace.write(workKey, route, by, write),
          start: async (workKey, seed) => workspace.start(workKey, seed, by, admissionId),
        };
        const context: CommandContext = {
          admission,
          caller: by.caller,
          act(): DocumentActTarget {
            const target = admission.target;
            if (target.kind !== "document" || !("fence" in target)) {
              throw refused("Select an exact document lifetime", "missing");
            }
            return { key: target.key, fence: target.fence };
          },
          basis: null,
          work: workPort,
          consumed,
          selectWork: async (spec, handle, select) => {
            const viewed = await workPort.view(handle.key, spec.route);
            if (!viewed) throw refused(`Work for ${spec.route} does not exist`, "work.unavailable");
            if (viewed.revision !== handle.revision) {
              throw new CommandRejected(
                { kind: "stale_revision", handle, live: viewed.revision },
                409,
              );
            }
            // The whole Work at this revision bounds what a confirmed success may retire; only a
            // command that declares retirement binds a plan, and its run always narrows it.
            if (
              executor.retire &&
              !retire.some((plan) => workKeyOf(plan.key) === workKeyOf(handle.key))
            )
              retire.push({ key: handle.key, consumedAt: viewed.revision, paths: [[]] });
            const parsed = spec.schema.parse(viewed.doc);
            const selected = select ? select(parsed, []) : {};
            consumed.push({
              kind: "work",
              probe: {
                handle,
                paths: [...(selected.cells ?? [])],
                ...(selected.edits ? { edits: [...selected.edits] } : {}),
              },
              expected: parsed,
            } as unknown as CommandContext["consumed"][number]);
            return parsed;
          },
          read: {
            receipts: (id?: string) => (id ? receipts.filter((r) => r.id === id) : [...receipts]),
          },
          clock: { now: () => new Date().toISOString() },
          ids: { mint: () => randomUUID() },
        };

        const boundExit = yield* Effect.result(
          Effect.tryPromise({
            try: () => executor.bind(context),
            catch: (error) => error,
          }),
        );
        if (boundExit._tag === "Failure") {
          const err = boundExit.failure;
          if (err instanceof CommandRejected && err.refusal.kind === "held") {
            const held: { readonly kind: HeldActionKind; readonly message: string } = {
              kind: err.refusal.act === "synchronize" ? "synchronize" : "discard",
              message: err.refusal.message,
            };
            return {
              prepared: { context, prepared: undefined, by, retire },
              claims: [],
              consumes: [],
              footprint: [],
              target: admission.target,
              held,
              retire: [],
            };
          }
          return yield* toRefused(err);
        }
        const bound = boundExit.success;

        if (bound.preflight) {
          yield* bindingStep(() => bound.preflight?.()).pipe(Effect.mapError(toRefused));
        }
        const rawPrepared = bound.prepare
          ? yield* bindingStep(() => bound.prepare?.()).pipe(Effect.mapError(toRefused))
          : undefined;
        const prepared = yield* Effect.try({
          try: () => executor.prepared.parse(rawPrepared),
          catch: toRefused,
        });

        return {
          prepared: { context, prepared, by, retire },
          claims: bound.claims ?? [],
          consumes: [...consumed, ...(bound.consumes ?? [])],
          footprint: bound.effects,
          target: admission.target,
          held: null,
          retire,
        };
      }),

    run: (boundPlan, stepRunner) =>
      Effect.gen(function* () {
        const outcomes: RecordedOutcome[] = [];
        const steps: ActionStep[] = [];
        const execution: ActionExecution = {
          prepared: boundPlan.prepared,
          recorded: (kind, stepKey) => steps.find((s) => s.kind === kind && s.key === stepKey),
          effect: () => Effect.void,
          publishWork: (workKey, route, patches) =>
            Effect.gen(function* () {
              const live = yield* Effect.promise(() => boundPlan.context.work.view(workKey, route));
              const res = yield* Effect.promise(() =>
                boundPlan.context.work.publish(workKey, route, [...patches], live?.revision ?? 0),
              );
              if (!res.ok) return yield* Effect.fail(refused("Work publish refused"));
              return res;
            }),
          step: (kind, stepKey, input, execute, stepOptions) =>
            Effect.gen(function* () {
              const requestId = randomUUID();
              const value = yield* execute(requestId).pipe(
                Effect.tap((result) =>
                  stepOptions?.check
                    ? Effect.try({
                        try: () => stepOptions.check!(result),
                        catch: (error) => error,
                      })
                    : Effect.void,
                ),
              );
              const recordedStep = {
                id: requestId,
                key: stepKey,
                kind,
                input,
                state: "succeeded",
                result: value ?? null,
              } as ActionStep;
              steps.push(recordedStep);
              if (kind === "native" || kind === "file") {
                outcomes.push({ kind, key: stepKey, input, result: value });
              }
              return value;
            }),
        };

        const legacyHomeWrites: Array<{ seq: number; sha256: Sha256 | null }> = [];
        const tapWrites = (ws: ReadonlyArray<{ seq: number; sha256: Sha256 | null }>) =>
          Effect.sync(() =>
            ws.forEach((w) => legacyHomeWrites.push({ seq: w.seq, sha256: w.sha256 })),
          );
        const homes = Context.get(options.homesServices, HomesService);
        const trackedHomes = Context.add(options.homesServices, HomesService, {
          ...homes,
          apply: (e, by) => homes.apply(e, by).pipe(Effect.tap(tapWrites)),
          applyThen: (e, then, by) =>
            homes.applyThen(e, then, by).pipe(Effect.tap((r) => tapWrites(r.writes))),
        });
        const baseRun = executor
          .run(boundPlan.context, execution)
          .pipe(
            Effect.provideService(ActiveStepRunner, stepRunner),
            Effect.provide(attemptHostLayer),
            Effect.provideService(RequestIdentity, boundPlan.by),
            Effect.mapError(toRefused),
          );
        const result = yield* Effect.provideContext(baseRun, trackedHomes);

        // What the run confirmed it wrote, cell by cell: each staged `edit` rung it consumed. The
        // journal retires these in its settle transaction, atomically with the receipt, and only
        // where untouched since the bound plan's `consumedAt` (P-089).
        const confirmedRetirement = executor.retire
          ? executor
              .retire(boundPlan.prepared, outcomes, boundPlan.context.admission.input)
              .flatMap((entry) => {
                const bound = boundPlan.retire.find(
                  (plan) => workKeyOf(plan.key) === workKeyOf(entry.work),
                );
                return bound && entry.paths.length
                  ? [
                      {
                        key: entry.work,
                        consumedAt: bound.consumedAt,
                        paths: entry.paths.map((path) => [...path, "edit"]),
                      },
                    ]
                  : [];
              })
          : [];
        return {
          result,
          confirmedRetirement,
          ...(legacyHomeWrites.length ? { legacyHomeWrites } : {}),
        };
      }),
  };
}

export interface CommandRuntime {
  readonly resolve: (key: string, input: unknown) => CoreCommand<any, any>;
  readonly execute: (
    admission: ActionAdmission,
    by: Writer,
    options?: {
      readonly wait?: boolean;
      readonly resent?: boolean;
      readonly sentAt?: string;
      readonly intentSha?: Sha256;
      readonly previewRef?: string;
    },
  ) => Effect.Effect<ActionReceipt, Refused, RevitRead | WorkRead | HomeRead | FeedDeps>;
  readonly reconcile: (sessionId?: string) => Effect.Effect<void>;
  readonly subscribeFleetReconcile: Effect.Effect<void, never, Scope.Scope>;
}

/** The HTTP host and embedded runtimes acquire the same command registry over `@pe/host-core`. */
export function bindCommandRuntime(
  journal: ActionJournal["Service"],
  fleet: RevitFleet["Service"],
  offer: Offer,
  deps: CommandDependencies,
  local: GatewayLocal,
  origin: () => string,
): CommandRuntime {
  const documentMark: HostOffers["documentMark"] = async ({ key }) => {
    await deps.marks.settled?.();
    return {
      observedSince: deps.marks.observedSince ?? null,
      changedAt: deps.marks.changedAt(key),
    };
  };
  const products = productExecutors({ ...deps, ...offer, documentMark });
  const podContext = (target: ExecutionTarget | undefined): Effect.Effect<PodContext> =>
    target?.kind === "document"
      ? fleet.roster.pipe(
          Effect.map(({ documents }) => ({
            podsRoot: deps.podsRoot,
            homesServices: deps.homesServices,
            pointer: documents.find(
              (doc) =>
                doc.act.key === target.key && (!target.session || doc.sessionId === target.session),
            )?.projectHome,
            invokeBridge: (key, body) =>
              nativeStep(
                fleet,
                {
                  session: target.session,
                  key: target.key,
                  act: "fence" in target ? { key: target.key, fence: target.fence } : null,
                },
                key,
                body,
              ),
          })),
        )
      : Effect.succeed({ podsRoot: deps.podsRoot, homesServices: deps.homesServices });
  const localFile = <A>(effect: Effect.Effect<A, unknown, FileSystem.FileSystem>) =>
    effect.pipe(Effect.provide(NodeFileSystem.layer), Effect.mapError(toRefused));
  const native: Record<string, CoreCommand<any, any>> = {
    ...products.executors,
    ...familyCommandsFor({
      fleet,
      revit: deps.nativeRead,
      cache: offer.cache,
      families: deps.families,
      captures: makeFamiliesHeavyStore(offer.cache),
      mark: documentMark,
      process: async (target) => (await fleetLifetime(fleet, target, "project")).process,
      pods: podContext,
      compose: (source, pods) => localFile(sealPodSpec(source, pods)),
      runDirectory: (pod, pods) => sourceRunDirectory(pod, deps, pods),
      readMember: (request, pods) => localFile(readMember(request, pods)),
      writeMember: (request, pods, by) =>
        localFile(
          writeMemberWithEvidence(request, pods).pipe(Effect.provideService(RequestIdentity, by)),
        ),
      writeCaptureRun: (pods, at, member, operation, outputs) =>
        localFile(writeCaptureRun(pods, at, member, operation, outputs)),
      view: (work) => deps.workspace.view(work, work.route),
      publish: (work, by, receipt, patches, revision) =>
        deps.workspace.publish(work, work.route, by, patches, revision, receipt),
      readWork: (work) => deps.workspace.read(work, work.route),
    }),
    "machine.bootstrap": bootstrapExecutor(deps.config),
  };
  for (const [key, op] of Object.entries(productLocal)) {
    if (op.effect !== "SessionWrite") continue;
    if (Object.hasOwn(native, key)) throw Error(`Command '${key}' has two native implementations`);
    native[key] = defineCommand(
      { key },
      {
        bind: (raw, ctx) =>
          Effect.gen(function* () {
            if (ctx.target?.kind !== "host")
              return yield* productRefusal(`'${key}' requires the host target`, "target.invalid");
            yield* Effect.tryPromise({
              try: async () =>
                requireEligibleCaller(await operationDefinition(key), ctx.by.caller, "/actions"),
              catch: toRefused,
            });
            const { input, paths } = yield* op.prepare(raw);
            return {
              prepared: input,
              target: ctx.target,
              consumes: [],
              claims: [],
              footprint: paths.map((path) => ({ kind: "file", path: absolutePath(path) })),
            };
          }),
        run: (input, step) =>
          step.contributed({ kind: "rhvac", key, input: { input } }).pipe(
            Effect.flatMap(stepResult),
            Effect.map((result) => ({ result })),
          ),
      },
    );
  }
  const legacy = desktopExecutors(
    withJournaledDispatch(fleet),
    offer,
    deps,
    local,
    origin,
    new Set(Object.keys(native)),
  );
  const resolve: CommandRuntime["resolve"] = (key, input) => {
    const direct = Object.hasOwn(native, key) ? native[key] : undefined;
    if (direct) return direct;
    if (key === "sheet.plan" || key === "sheet.apply") {
      const work = workHandleSchema.safeParse(
        input && typeof input === "object" ? Reflect.get(input, "work") : undefined,
      );
      const product = work.success ? products.sheets.get(work.data.key.route)?.[key] : undefined;
      if (product) return product;
    }
    return toCoreCommand(legacy(key), key, {
      journal,
      workspace: deps.workspace,
      homesServices: deps.homesServices,
    });
  };
  const reconcile = (sessionId?: string) =>
    journal
      .reconcile(sessionId)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Action journal reconciliation deferred: ${String(cause)}`),
        ),
      );
  const execute: CommandRuntime["execute"] = (admission, by, options) => {
    const journalOptions = { id: admission.id, target: admission.target, ...options };
    return journal.execute(
      resolve(admission.key, admission.input),
      admission.input,
      by,
      journalOptions,
    );
  };
  const subscribeFleetReconcile: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    yield* Effect.forkScoped(reconcile());
    yield* Effect.forkScoped(
      Stream.runForEach(fleet.events, (event) =>
        event.type === "roster" ? reconcile() : Effect.void,
      ).pipe(Effect.ignore),
    );
  });
  return {
    resolve,
    execute,
    reconcile,
    subscribeFleetReconcile,
  };
}
