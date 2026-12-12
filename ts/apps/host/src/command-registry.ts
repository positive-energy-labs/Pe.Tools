import type { FamiliesReader } from "@pe/families-host";
import { familyExecutors } from "@pe/families-host/node";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import {
  catalogWorkSpecs,
  FEED_PATH,
  type ActionAdmission,
  type ActionReceipt,
  type ActionStep,
  type DocumentActTarget,
  type WriteBoundaryBinding,
} from "@pe/host-contracts/agent";
import { usesOf } from "@pe/host-contracts/agent/handle";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import {
  ActionJournal,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  type HomesService,
  type PagePreviewCapturer,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  type RhvacRunner,
  WorkRead,
  WorkWrite,
  type Command as CoreCommand,
  type CommandRetirementPlan,
  type HeldActionKind,
  type StepRunner,
  type Writer,
} from "@pe/host-core";
import type { ActionExecution, AttemptServices } from "@pe/host-internal/action-execution";
import { CatalogCommand } from "@pe/host-internal/catalog-command-context";
import type { HomeFiles } from "@pe/host-internal/home-files";
import type { CaptureKinds } from "@pe/host-internal/kept-captures";
import type { HostNativeRead } from "@pe/host-internal/native-read";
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
import { bodyOf } from "@pe/host-internal/read-graph";
import { commands } from "@pe/product-catalog/actions";
import { isPeRouteId, linkedCatalog, matchPeRoute, peRoutes } from "@pe/product-catalog/catalog";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { Context, Effect, Layer, Scope, Stream } from "effect";
import type { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { commandCatalogAxes } from "../../../packages/host-contracts/src/agent/command-axes.ts";
import { nativeReadResolveEndpoint } from "../../../packages/host-contracts/src/agent/native-read-endpoint.ts";
import { bootstrapExecutor } from "./bootstrap.ts";
import { catalogWorkExecutors } from "./catalog-work-actions.ts";
import {
  commandReadOwnership,
  commandResources,
  type CommandResourceDependencies,
  type CommandResources,
  type NativeReadTerminals,
} from "./command-reads.ts";
import { readsOnly } from "./gateway-catalog.ts";
import type { DesktopHostConfigValue } from "./desktop-config.ts";
import {
  commandLeafRefusal,
  fleetCurrentDocument,
  fleetLifetime,
  readFleet,
} from "./fleet-helpers.ts";
import type { PictureCaptureStore } from "./captures-route.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import type { HomesServices } from "./home-apply.ts";
import { NativeReadRecorder } from "./native-reads.ts";
import { gatewayExecutor, type GatewayLocal } from "./gateway-actions.ts";
import { instancesExecutors, type InstancesActionDependencies } from "./instances-actions.ts";
import { nativeInputSchema } from "./native-input.ts";
import { readNativeReceipt } from "./native-receipts.ts";
import { productPagesRoots } from "./page-libraries.ts";
import { pagePublicationExecutor } from "./page-publication.ts";
import { pageLibrary } from "./pages-route.ts";
import {
  createPodNativeRuntime,
  runPods,
  sealPodSpec,
  sourceRunDirectory,
  writeCaptureRun,
  writeMemberOnce,
} from "./pod-command-helpers.ts";
import { podsExecutors } from "./pods-actions.ts";
import { productExecutors } from "./product-executors.generated.ts";
import { recordRead } from "./read-fences.ts";
import { readMember } from "./settings.ts";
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
  "work.apply": "Act",
  "work.history": "Act",
  "view.open": "Act",
  "view.set": "Act",
  "notices.presence": "Act",
  "work.list": "Reading",
  "work.get": "Reading",
  "view.get": "Reading",
  "reads.value": "Reading",
  "actions.read": "Reading",
};

const readEffect = (route: (typeof peRoutes)[keyof typeof peRoutes]) =>
  route.catalog.effect === "Read" || route.catalog.effect === "TransactRead";

function peDoorKind(id: keyof typeof peRoutes): HostDoorKind {
  const route = peRoutes[id];
  return (
    routeKinds[id] ?? (route.format === "asset" ? "File" : readEffect(route) ? "Reading" : "Act")
  );
}

function sealPeDoor(id: keyof typeof peRoutes, expected: HostDoorKind) {
  const route = peRoutes[id];
  if (!linkedCatalog().entries.has(`route:${id}`)) throw Error(`Unsealed host route: ${id}`);
  const isRead = readEffect(route);
  const kind = peDoorKind(id);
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
    { ...nativeReadResolveEndpoint, kind: "Reading" },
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

/** Mixed owner mounts choose the lifetime declared by each linked route. */
export function peMountKind(method: string, path: string): HostDoorKind {
  return peDoorKind(peMountId(method, path));
}

export function requirePeMount(method: string, path: string, expected: HostDoorKind) {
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

export const graphRouteIds: readonly string[] = ["reads.value"];

export { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";

export const operationDeclaration = (key: string) => linkedCatalog().entries.get(key)?.call;

interface HostReadDefinition {
  readonly name: string;
  readonly input: import("zod").ZodType;
  readonly output: import("zod").ZodType;
  readonly run: (context: any, args: any) => unknown;
  readonly contract?: import("@pe/host-contracts/agent/handle").AnyReadHandle;
}
export interface HostReadModule {
  readonly reads?: Readonly<Record<string, HostReadDefinition>>;
  readonly leaves?: Readonly<Record<string, (raw: any, port: any) => unknown>>;
}
export interface HostReadRegistry {
  readonly reads: Map<string, HostReadDefinition>;
  readonly leaves: Record<string, (raw: any, port: any) => unknown>;
  register(definitions?: HostReadModule["reads"], inputs?: HostReadModule["leaves"]): () => void;
}
/** Trusted host modules extend the graph without an endpoint or port branch. */
export function readRegistry(modules: readonly HostReadModule[]): HostReadRegistry {
  const reads: HostReadRegistry["reads"] = new Map();
  const leaves: Record<string, (raw: any, port: any) => unknown> = Object.create(null);
  const serviceInputs = new Set([
    "native",
    "resource",
    "work",
    "work-scope",
    "work-timeline",
    "document-mark",
  ]);
  const register = (
    definitions: HostReadModule["reads"] = {},
    inputs: HostReadModule["leaves"] = {},
  ) => {
    const incoming = Object.values(definitions),
      names = new Set<string>();
    for (const definition of incoming) {
      const held = reads.get(definition.name);
      if ((held && held !== definition) || names.has(definition.name))
        throw Error(`Duplicate host read ${definition.name}`);
      names.add(definition.name);
      for (const key of definition.contract ? usesOf(definition.contract) : [])
        try {
          bodyOf({ key });
        } catch {
          throw Error(`Host read ${definition.name} uses '${key}', which has no body on this host`);
        }
    }
    for (const name of Object.keys(inputs))
      if (
        Object.hasOwn(leaves, name) ||
        serviceInputs.has(name) ||
        name.startsWith("file:") ||
        name.startsWith("local:")
      )
        throw Error(`Duplicate host leaf ${name}`);
    for (const definition of incoming) reads.set(definition.name, definition);
    Object.assign(leaves, inputs);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const definition of incoming)
        if (reads.get(definition.name) === definition) reads.delete(definition.name);
      for (const [name, take] of Object.entries(inputs))
        if (leaves[name] === take) delete leaves[name];
    };
  };
  for (const module of modules) register(module.reads, module.leaves);
  return { reads, leaves, register };
}

type CommandDependencies = CommandResourceDependencies &
  Pick<HostOffers, "projectLifetime" | "runPods"> &
  InstancesActionDependencies & {
    families?: FamiliesReader["Service"];
    homes?: HomesService["Service"];
    pagePreviewCapturer?: PagePreviewCapturer["Service"];
    pictures?: PictureCaptureStore["Service"];
    workWrite?: WorkWrite["Service"];
    nativeRead?: HostNativeRead["Service"];
    homesServices?: Context.Context<HomesServices>;
    rhvacRunner?: RhvacRunner["Service"];
  };

/** The offer as this host's own executors take it: `HeavyReadCache`, kept captures, roots, and files. */
export interface Offer extends HostOffer {
  readonly cache: HeavyReadCache["Service"];
}

/** Build a desktop host `Offer` over `@pe/host-core`'s `HeavyReadCache` and `DesktopHostConfigValue`. */
export function makeHostOffer(
  cache: HeavyReadCache["Service"],
  files: HomeFiles["Service"],
  captures: { readonly kept: CaptureKinds },
  config: Pick<DesktopHostConfigValue, "sourceRoot" | "rootPath">,
): Offer {
  return {
    cache,
    captures,
    files,
    roots: { sourceRoot: config.sourceRoot, rootPath: config.rootPath },
  };
}

/** Composed once for this exact runtime. Invocation-local facts live only in bind/prepare. */
function commandRegistry(
  fleet: CommandFleet,
  offer: Offer,
  deps: CommandDependencies,
  local: GatewayLocal,
  origin?: () => string,
): CommandRegistry {
  const implementations: Record<string, CommandExecutor> = {
    "work.start": workStartExecutor(deps.workspace, deps.config),
    "page.publish": pagePublicationExecutor(
      productPagesRoots,
      origin ??
        (() =>
          process.env[hostProcessIdentity.hostBaseUrlVariable] ||
          hostProcessIdentity.defaultHostBaseUrl),
      pageLibrary,
      deps.pictures!,
      { capturer: deps.pagePreviewCapturer, config: deps.config },
    ),
  };
  const run: NonNullable<HostOffers["runPods"]> = (effect, options) =>
    runPods(deps, effect, options);
  const products = productExecutors(fleet, {
    ...deps,
    ...offer,
    cache: offer.cache,
    runPods: run,
    projectLifetime: async (target) => (await fleetLifetime(fleet, target, "project")).process,
  });
  for (const group of [
    familyExecutors(offer.cache, fleet, {
      ...createPodNativeRuntime(fleet, run, deps),
      captures: makeFamiliesHeavyStore(offer.cache),
      families: deps.families,
      run,
      readFleet,
      nativeInputSchema,
      projectDocument: async (target) => (await fleetLifetime(fleet, target, "project")).document,
      currentProject: (target, process) => fleetCurrentDocument(fleet, target, "project", process),
      sealPodSpec,
      sourceRunDirectory: (pod, pods) => sourceRunDirectory(pod, deps, pods),
      readMember,
      writeCaptureRun,
      writeMemberOnce,
    }),
    podsExecutors(fleet, deps),
    instancesExecutors(deps),
    products.executors,
    sheetExecutors(fleet, deps, products.sheets),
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
  const recover: NonNullable<CommandExecutor["recover"]> = async (step) => {
    if (step.kind !== "native") return { step, evidence: { reason: "No native step" } };
    if (!step.process) throw Error("No exact native process was captured for this step");
    // effect-edge: island, phase 5
    const dispatched = await Effect.runPromise(
      readNativeReceipt(step.id, step.process).pipe(
        Effect.provideService(RevitFleet, fleet as RevitFleet["Service"]),
      ),
    );
    const { outcome } = dispatched;
    const { id, key, kind, input, process: proc } = step;
    const base = { id, key, kind, input, ...(proc ? { process: proc } : {}) };
    const next: ActionStep =
      outcome.kind === "succeeded"
        ? { ...base, state: "succeeded", result: (outcome.result ?? null) as {} | null }
        : outcome.kind === "failed"
          ? { ...base, state: "failed", error: outcome.message, status: outcome.status }
          : outcome.kind === "cancelled"
            ? {
                ...base,
                state: "cancelled",
                error: "Cancelled",
                status: 499,
                ...(outcome.notDispatched ? { notDispatched: true } : {}),
              }
            : outcome.kind === "refused"
              ? {
                  ...base,
                  state: "failed",
                  error: outcome.message,
                  status: 409,
                  notDispatched: true,
                }
              : { ...base, state: "unknown", error: outcome.message, status: 503 };
    return {
      step: next,
      evidence: dispatched.evidence ? { sha256: dispatched.evidence.sha256 } : undefined,
    };
  };
  const cancel = (requestId: string) => fleet.cancel(requestId);
  const complete = (entry: CommandExecutor, key?: string): CommandExecutor => {
    const definition = entry.definition;
    return {
      ...entry,
      definition,
      bind: entry.bind,
      run: (context, execution) => {
        const { target, input } = context.admission;
        const run =
          key && readsOnly(key, input) && target.kind === "document"
            ? "fence" in target
              ? entry
                  .run(context, execution)
                  .pipe(
                    Effect.provideService(NativeReadRecorder, (confirmed) =>
                      recordRead(context.caller, confirmed),
                    ),
                  )
              : Effect.fail(refused("The document target lacks an exact key and fence", "missing"))
            : entry.run(context, execution);
        return key ? run.pipe(Effect.provideService(CatalogCommand, key)) : run;
      },
      recover: entry.recover ?? recover,
      cancel: entry.cancel ?? cancel,
    };
  };
  const ownExecutors = new Set(Object.keys(implementations));
  for (const [key, definition] of Object.entries(commands)) {
    const boundary = (definition as { writeBoundary?: WriteBoundaryBinding }).writeBoundary;
    if (boundary?.phase !== "preview" || implementations[key]) continue;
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
              ownExecutors.has(key) && boundary.phase === "preview" && !entry.sealOnly,
            )
          : entry;
    if (modelWrite && wrapped.boundary !== "work")
      throw Error(`ModelWrite ${key} is not behind the Work write boundary`);
    implementations[key] = complete(wrapped, key);
  }
  for (const key of Object.keys(commands))
    if (!implementations[key]) throw Error(`Semantic command '${key}' has no executor`);
  return (key) => {
    const declared = Object.hasOwn(implementations, key) ? implementations[key] : undefined;
    if (declared) return declared;
    if (!isAnyOperationKey(key)) throw Error(`Undeclared host command '${key}'`);
    const executor = gatewayExecutor(key, fleet, local, deps.pictures!, {
      config: deps.config,
      homeRead: deps.homeRead,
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
  readonly workConsumedAt: number | null;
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
  meta: Pick<ActionAdmission, "id" | "key" | "target">,
  options: {
    readonly journal: ActionJournal["Service"];
    readonly workWrite?: WorkWrite["Service"];
    readonly workspace?: CommandResourceDependencies["workspace"];
    readonly homesServices?: Context.Context<HomesServices>;
  },
): CoreCommand<Record<string, unknown>, BoundExecutorPlan> {
  return {
    key: meta.key,
    bind: (input, { by }) =>
      Effect.gen(function* () {
        const admission: ActionAdmission = {
          id: meta.id,
          key: meta.key,
          target: meta.target,
          input,
        };
        const receipts = yield* options.journal
          .read({})
          .pipe(Effect.provideService(RequestIdentity, by));
        const consumed: CommandContext["consumed"] = [];
        let workConsumedAt: number | null = null;
        const workspace = options.workspace;
        const workPort: CommandContext["work"] = {
          read: (workKey, route) => {
            if (!workspace) return Promise.reject(refused("Work storage is unavailable"));
            return workspace.readUncaptured(workKey, route);
          },
          view: (workKey, route) => {
            if (!workspace) return Promise.reject(refused("Work storage is unavailable"));
            return workspace.viewUncaptured(workKey, route);
          },
          publish: (workKey, route, patches, expectedRevision) => {
            if (!workspace) return Promise.reject(refused("Work storage is unavailable"));
            return workspace.publish(workKey, route, patches, expectedRevision);
          },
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
            workConsumedAt = viewed.revision;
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
              prepared: { context, prepared: undefined, by, workConsumedAt },
              claims: [],
              consumes: [],
              footprint: [],
              target: admission.target,
              held,
              retire: null,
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
          prepared: { context, prepared, by, workConsumedAt },
          claims: bound.claims ?? [],
          consumes: [...consumed, ...(bound.consumes ?? [])],
          footprint: bound.effects,
          target: admission.target,
          held: null,
          retire: null,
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
              // When the desktop `RouteWorkspace` is mounted, publish through it so the stored
              // envelope shape, in-memory view, FactClock, and `/feed` stay in sync with
              // `/pe/route-state/:route` (otherwise `settings.adopt` writes an invisible basis).
              if (options.workspace) {
                const live = yield* Effect.promise(() =>
                  options.workspace!.viewUncaptured(workKey, route),
                );
                const res = yield* Effect.promise(() =>
                  options.workspace!.publish(
                    workKey,
                    route,
                    [...patches],
                    live?.revision ?? 0,
                    boundPlan.context.admission.id,
                  ),
                );
                if (!res.ok) return yield* Effect.fail(refused("Work publish refused"));
                return res;
              }
              if (options.workWrite) {
                const updated = yield* options.workWrite
                  .put(workKey, { patches, expectedRevision: 0 }, boundPlan.by)
                  .pipe(Effect.mapError(toRefused));
                return {
                  ok: true as const,
                  revision: updated.revision,
                  doc: updated.doc,
                  envelope: { revision: updated.revision, doc: updated.doc },
                } as unknown as Extract<
                  import("@pe/host-contracts/agent").RouteStateWriteResult,
                  { ok: true }
                >;
              }
              return yield* Effect.fail(refused("Work storage is unavailable"));
            }),
          step: (kind, stepKey, input, execute, stepOptions) =>
            Effect.gen(function* () {
              const requestId = randomUUID();
              const value =
                kind === "file" || kind === "publication"
                  ? yield* stepRunner.local({
                      kind,
                      key: stepKey,
                      input,
                      requestId,
                      execute: (id) =>
                        execute(id).pipe(
                          Effect.tap((result) =>
                            stepOptions?.check
                              ? Effect.try({
                                  try: () => stepOptions.check!(result),
                                  catch: (error) => error,
                                })
                              : Effect.void,
                          ),
                        ),
                    })
                  : yield* execute(requestId).pipe(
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

        const baseRun = executor
          .run(boundPlan.context, execution)
          .pipe(
            Effect.provideService(ActiveStepRunner, stepRunner),
            Effect.provide(attemptHostLayer as unknown as Layer.Layer<AttemptServices>),
            Effect.provideService(RequestIdentity, boundPlan.by),
            Effect.mapError(toRefused),
          );
        const result = yield* options.homesServices
          ? Effect.provideContext(
              baseRun as Effect.Effect<unknown, Refused, HomesServices>,
              options.homesServices,
            )
          : baseRun;

        let confirmedRetirement: CommandRetirementPlan | null = null;
        if (executor.retire && boundPlan.workConsumedAt !== null) {
          const declared = executor.retire(
            boundPlan.prepared,
            outcomes,
            boundPlan.context.admission.input,
          );
          if (options.workspace) {
            const consumedAt = boundPlan.workConsumedAt;
            const overlapsPath = (
              a: readonly (string | number)[],
              b: readonly (string | number)[],
            ) => {
              const len = Math.min(a.length, b.length);
              for (let i = 0; i < len; i++) if (String(a[i]) !== String(b[i])) return false;
              return true;
            };
            const readPath = (root: unknown, path: readonly (string | number)[]): unknown => {
              let cur: unknown = root;
              for (const seg of path) {
                if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
                cur = (cur as Record<string, unknown>)[String(seg)];
              }
              return cur;
            };
            for (const entry of declared) {
              if (!entry.paths.length) continue;
              const current = yield* Effect.promise(() =>
                options.workspace!.viewUncaptured(entry.work, entry.route),
              );
              if (!current) continue;
              const history = current.history;
              const writtenAt = (path: readonly (string | number)[]) => {
                if (history) {
                  for (let i = history.acks.length - 1; i >= 0; i--) {
                    const ack = history.acks[i]!;
                    if (ack.patches.some((patch) => overlapsPath(patch.path, path))) {
                      return ack.revision;
                    }
                  }
                  if (history.from <= consumedAt + 1) return consumedAt;
                }
                return null;
              };
              const patches: Array<{ path: string[]; value: unknown }> = [];
              for (const path of entry.paths) {
                const cell = readPath(current.doc, path) as { edit?: unknown } | undefined;
                if (!cell?.edit) continue;
                const editPath = [...path, "edit"];
                const lastWrite = writtenAt(editPath);
                if (lastWrite === null || lastWrite > consumedAt) continue;
                patches.push({ path: editPath.map(String), value: null });
              }
              if (patches.length) {
                yield* Effect.promise(() =>
                  options.workspace!.publish(
                    entry.work,
                    entry.route,
                    patches,
                    current.revision,
                    boundPlan.context.admission.id,
                  ),
                );
              }
            }
          } else {
            const first = declared.find((entry) => entry.paths.length > 0);
            if (first) {
              confirmedRetirement = {
                key: first.work,
                consumedAt: boundPlan.workConsumedAt,
                paths: first.paths,
              };
            }
          }
        }
        return { result, confirmedRetirement };
      }),
  };
}

export interface CommandRuntime {
  readonly resolve: CommandRegistry;
  readonly resources: CommandResources;
  readonly readOwnership: ReturnType<typeof commandReadOwnership>["readOwnership"];
  readonly execute: (
    admission: ActionAdmission,
    by: Writer,
    options?: { readonly wait?: boolean; readonly resent?: boolean; readonly sentAt?: string },
  ) => Effect.Effect<ActionReceipt, Refused, RevitRead | WorkRead | HomeRead | FeedDeps>;
  readonly reconcile: (sessionId?: string) => Effect.Effect<void>;
  readonly subscribeFleetReconcile: Effect.Effect<void, never, Scope.Scope>;
}

/** The HTTP host and embedded runtimes acquire the same command registry over `@pe/host-core`. */
export function bindCommandRuntime(
  journal: ActionJournal["Service"],
  fleet: RevitFleet["Service"],
  offer: Offer,
  deps: CommandDependencies & { nativeReads?: NativeReadTerminals },
  local: GatewayLocal,
  origin?: () => string,
): CommandRuntime {
  const owned = commandReadOwnership(deps.nativeRead, deps.nativeReads);
  const resources = commandResources(fleet, deps, async (id) => {
    const systemIdentity = {
      requestId: randomUUID(),
      caller: { kind: "human" as const, via: "local" as const },
      readOnly: true,
    };
    // effect-edge: island, phase 5
    const rows = await Effect.runPromise(
      journal.read({ id }).pipe(Effect.provideService(RequestIdentity, systemIdentity)),
    );
    return rows[0];
  });
  const journaledFleet = withJournaledDispatch(fleet);
  const resolve = commandRegistry(
    journaledFleet,
    offer,
    { ...deps, nativeRead: owned.nativeRead },
    local,
    origin,
  );
  const reconcile = (sessionId?: string) =>
    journal
      .reconcile(sessionId)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Action journal reconciliation deferred: ${String(cause)}`),
        ),
      );
  const execute: CommandRuntime["execute"] = (admission, by, options) => {
    if (admission.key === "machine.bootstrap") {
      return journal.execute(
        bootstrapExecutor(deps.config) as unknown as CoreCommand<unknown, unknown>,
        admission.input,
        by,
        {
          id: admission.id,
          target: admission.target,
          wait: options?.wait,
          resent: options?.resent,
          sentAt: options?.sentAt,
        },
      );
    }
    const executor = resolve(admission.key);
    const coreCommand = toCoreCommand(
      executor,
      { id: admission.id, key: admission.key, target: admission.target },
      {
        journal,
        workWrite: deps.workWrite,
        workspace: deps.workspace,
        homesServices: deps.homesServices,
      },
    );
    return journal.execute(coreCommand, admission.input, by, {
      id: admission.id,
      target: admission.target,
      wait: options?.wait,
      resent: options?.resent,
      sentAt: options?.sentAt,
    });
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
    resources,
    readOwnership: owned.readOwnership,
    execute,
    reconcile,
    subscribeFleetReconcile,
  };
}
