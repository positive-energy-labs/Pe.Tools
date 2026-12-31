import { z } from "zod";
import type { FamiliesReader } from "@pe/families/host";
import { NodeFileSystem } from "@effect/platform-node";
import {
  FEED_PATH,
  workHandleSchema,
  type ActionAdmission,
  type ActionReceipt,
} from "@pe/host-contracts/agent";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import {
  ActionJournal,
  defineCommand,
  documentMarkOf,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  WorkRead,
  Work,
  type AdmissionDoorKind,
  type BindContext,
  type Command as CoreCommand,
  type RouteAdmissionEntry,
  type Sha256,
  type Writer,
} from "@pe/host-core";
import type { HostOffer, HostOffers } from "@pe/host-internal/product";
import { openProductDocument, productDecode } from "@pe/host-internal/product-command";
import { commands } from "@pe/product-catalog/actions";
import { isPeRouteId, linkedCatalog, matchPeRoute, peRoutes } from "@pe/product-catalog/catalog";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { Context, Effect, Scope, Stream, type FileSystem } from "effect";
import type { HttpRouter } from "effect/http";
import { resolve as absolutePath } from "node:path";
import { catalogWorkExecutors } from "./catalog-work-actions.ts";
import type { RouteWorkspace } from "@pe/runtime";
import {
  commandLeafRefusal,
  fleetCurrentDocument,
  fleetLifetime,
  type LeafRoute,
} from "./fleet-helpers.ts";
import type { EvidenceStore } from "./evidence/routes.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import type { HomesServices } from "./home-apply.ts";
import { gatewayExecutor, type GatewayLocal } from "./gateway-actions.ts";
import { RevitOperatorClient } from "./local/revit-transport.ts";
import { MachineOwner } from "./machine.ts";
import type { InstancesActionDependencies } from "./desk/operator.ts";
import { instancesExecutors } from "./desk/controls.ts";
import { productPagesRoots } from "./page-libraries.ts";
import { pagePublicationExecutor } from "./page-publication.ts";
import { pageLibrary } from "./pages-route.ts";
import {
  type PodDependencies,
  podContextFor,
  sealPodSpec,
  sourceRunDirectory,
  writeCaptureRun,
} from "./pod-command-helpers.ts";
import { podsExecutors } from "./pods-actions.ts";
import {
  familyCommandsFor,
  productExecutors,
  publishProducts,
  productLocal,
} from "./product-executors.generated.ts";
import { readMember, writeMemberWithEvidence } from "./settings.ts";
import { LocalOpError } from "@pe/host-internal/local-error";
import { productRefusal, stepResult } from "@pe/host-internal/product-command";
import { settingsFileExecutors } from "./settings-file-work.ts";
import { decisionsExecutors, type DecisionServices } from "./decisions-verbs.ts";
import { findingsExecutors, type FindingsRuntimeValue } from "./slots/findings.ts";
import { sheetExecutors } from "./slots/sheet.ts";
import { workStartExecutor } from "./work-start.ts";

type HostDoorKind = "Reading" | "Act" | "Command" | "File";

const routeKinds: Readonly<Partial<Record<keyof typeof peRoutes, HostDoorKind>>> = {
  "actions.admit": "Command",
  "blobs.put": "File",
  "operation.call": "Command",
  "page.publish": "Command",
};

const peRouteAdmissions: Readonly<Partial<Record<keyof typeof peRoutes, AdmissionDoorKind>>> = {
  "builds.list": "read",
  "builds.get": "read",
  "targets.resolve": "read",
  "operation.call": "read",
  "capabilities.act": "read",
  "reads.value": "public",
  "turn.element-names": "public",
  "pages.capture": "public",
};

function peRouteAdmission(id: keyof typeof peRoutes): AdmissionDoorKind {
  const explicit = peRouteAdmissions[id];
  if (explicit) return explicit;
  const route = peRoutes[id];
  if ("admission" in route && typeof route.admission === "string") {
    return route.admission as AdmissionDoorKind;
  }
  return route.method === "GET" ? "public" : "writer";
}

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
  return { id, ...route, kind, admission: peRouteAdmission(id) };
}

export function hostDoor(id: string, kind: HostDoorKind) {
  if (!isPeRouteId(id)) throw Error(`Undeclared host route '${id}'`);
  return sealPeDoor(id, kind);
}

type LocalMount = {
  readonly method: Parameters<HttpRouter.HttpRouter["add"]>[0];
  readonly path: HttpRouter.PathInput;
  readonly kind: HostDoorKind;
  readonly admission: AdmissionDoorKind;
  readonly surface?: "recorded-spa";
};

function localMounts(): readonly LocalMount[] {
  return [
    { method: "GET", path: FEED_PATH, kind: "Reading", admission: "public" },
    { method: "GET", path: "/pe/history", kind: "Reading", admission: "read" },
    { method: "POST", path: "/pe/history", kind: "Act", admission: "writer" },
    { method: "GET", path: "/families/readings", kind: "Reading", admission: "public" },
    { method: "*", path: "/family/readings", kind: "Reading", admission: "public" },
    { method: "POST", path: "/schedules/readings", kind: "Reading", admission: "public" },
    { method: "*", path: "/pages/*", kind: "File", admission: "public" },
    { method: "GET", path: "/captures/*", kind: "File", admission: "public" },
    { method: "GET", path: "/captures/:asset", kind: "File", admission: "public" },
    { method: "GET", path: "/pe/pod-icons/*", kind: "File", admission: "public" },
    { method: "GET", path: "/pe/revit-command-icons/:asset", kind: "File", admission: "public" },
    { method: "GET", path: "/instances/readings", kind: "Reading", admission: "public" },
    { method: "GET", path: "/schemas/settings/*", kind: "Reading", admission: "public" },
    { method: "GET", path: hostProcessIdentity.healthPath, kind: "Reading", admission: "public" },
    { method: "GET", path: "/host/install", kind: "Reading", admission: "public" },
    { method: "GET", path: "/*", kind: "Reading", admission: "public" },
    { method: "*", path: "/*", kind: "Reading", admission: "writer" },
    { method: "*", path: "/*", kind: "File", surface: "recorded-spa", admission: "writer" },
    { method: "*", path: "/schemas/settings/*", kind: "Reading", admission: "writer" },
    { method: "*", path: "/host/install", kind: "Reading", admission: "writer" },
    { method: "GET", path: "/host/update", kind: "Reading", admission: "public" },
    { method: "POST", path: "/host/update/automatic", kind: "Act", admission: "owner-local" },
    { method: "POST", path: "/host/update", kind: "Command", admission: "owner-local" },
    { method: "POST", path: hostProcessIdentity.shutdownPath, kind: "Act", admission: "service" },
    { method: "POST", path: "/admin/window", kind: "Act", admission: "service" },
    { method: "POST", path: "/api/revit/receipts", kind: "Act", admission: "public" },
    { method: "POST", path: "/api/revit/observations", kind: "Act", admission: "writer" },
    { method: "GET", path: "/find", kind: "Reading", admission: "public" },
    {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/pe/mcp",
      kind: "Reading",
      admission: "public",
    },
    { method: "*", path: "/pe/mcp", kind: "Command", admission: "writer" },
    { method: "GET", path: "/pe/bridge", kind: "Reading", admission: "public" },
    { method: "*", path: "/demo/instances/*", kind: "Act", admission: "writer" },
  ] as const;
}

export function declaredDoorAdmissions(): readonly RouteAdmissionEntry[] {
  const entries: RouteAdmissionEntry[] = [];
  for (const mount of localMounts()) {
    if (mount.surface) continue;
    if (mount.method === "*" && mount.path === "/pages/*") {
      entries.push({ method: "GET", path: mount.path, admission: "public" });
      entries.push({ method: "*", path: mount.path, admission: "writer" });
      continue;
    }
    if (mount.method === "*" && mount.path === "/demo/instances/*") {
      entries.push({ method: "GET", path: mount.path, admission: "public" });
      entries.push({ method: "*", path: mount.path, admission: "writer" });
      continue;
    }
    entries.push({ method: mount.method, path: mount.path, admission: mount.admission });
  }
  for (const id of Object.keys(peRoutes) as (keyof typeof peRoutes)[]) {
    const route = peRoutes[id];
    if (typeof route?.method !== "string" || typeof route?.path !== "string") continue;
    entries.push({
      method: route.method,
      path: route.path,
      admission: peRouteAdmission(id),
    });
  }
  return entries;
}

function peMountId(method: string, path: string) {
  const match = matchPeRoute(method, path);
  if (match?.route.path !== path) throw Error(`Undeclared host route: ${method} ${path}`);
  return match.id;
}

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
    (route) => route.method === method && route.path === path && route.surface === surface,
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
  return {
    method,
    path,
    kind: local.kind,
    admission: local.admission,
    address: [method, path] as const,
  };
}

export { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";

export const operationDeclaration = (key: string) => linkedCatalog().entries.get(key)?.call;

type CommandDependencies = PodDependencies &
  Pick<HostOffers, "rhvac" | "readings"> & {
    nativeRead: RevitRead["Service"];
  } & InstancesActionDependencies & {
    machine: MachineOwner["Service"];
    families?: FamiliesReader["Service"];
    pictures: EvidenceStore["Service"];
    workspace: RouteWorkspace;
    placementBuild: Effect.Success<typeof import("./local/placement-plans.ts").placementPlans>;
    homesServices: Context.Context<HomesServices>;
    findings?: FindingsRuntimeValue;
    decisions?: DecisionServices;
  };

export interface Offer extends HostOffer {
  readonly cache: HeavyReadCache["Service"];
}

function toRefused(error: unknown): Refused {
  if (error instanceof Refused) return error;
  if (error instanceof LocalOpError)
    return productRefusal(error.message, "operation.local", error.statusCode ?? 500);
  return new Refused({
    problem: "command.failed",
    status: 500,
    message: error instanceof Error ? error.message : String(error),
  });
}

export interface CommandRuntime {
  readonly resolve: (key: string, input: unknown, route?: LeafRoute) => CoreCommand<any, any>;
  readonly execute: (
    admission: ActionAdmission,
    by: Writer,
    options?: {
      readonly wait?: boolean;
      readonly resent?: boolean;
      readonly sentAt?: string;
      readonly intentSha?: Sha256;
      readonly previewRef?: string;
      readonly route?: LeafRoute;
    },
  ) => Effect.Effect<ActionReceipt, Refused, RevitRead | WorkRead | HomeRead | FeedDeps>;
  readonly reconcile: (sessionId?: string) => Effect.Effect<void>;
  readonly subscribeFleetReconcile: Effect.Effect<void, never, Scope.Scope>;
}

const planRoutes = new Map<string, { stage: string; commit: string }>();
for (const command of Object.values(commands)) {
  if (!("verbRoute" in command) || command.verbRoute?.phase !== "apply") continue;
  const { kind, key, previewKey } = command.verbRoute;
  if (planRoutes.has(kind)) throw Error(`Duplicate staged plan kind '${kind}'.`);
  planRoutes.set(kind, { stage: previewKey, commit: key });
}

export function bindCommandRuntime(
  journal: ActionJournal["Service"],
  fleet: RevitFleet["Service"],
  offer: Offer,
  deps: CommandDependencies,
  local: GatewayLocal,
  origin: () => string,
): CommandRuntime {
  const documentMark: HostOffers["documentMark"] = async (act) =>
    documentMarkOf((await fleetCurrentDocument(fleet, act, false)).document);
  const offers = {
    ...deps,
    ...offer,
    documentMark,
  };
  const products = productExecutors(offers);
  if (deps.readings) publishProducts(deps.readings, offers);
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
      pods: (target) => podContextFor(deps, fleet, target),
      compose: (source, pods) => localFile(sealPodSpec(source, pods)),
      runDirectory: (pod, pods) => localFile(sourceRunDirectory(pod, pods)),
      readMember: (request, pods) => localFile(readMember(request, pods)),
      writeMember: (request, pods, by) =>
        localFile(
          writeMemberWithEvidence(request, pods).pipe(Effect.provideService(RequestIdentity, by)),
        ),
      writeCaptureRun: (pods, at, member, operation, outputs) =>
        localFile(writeCaptureRun(pods, at, member, operation, outputs)),
      publish: (work, by, receipt, patches, revision) =>
        deps.workspace.publish(work, work.route, by, patches, revision, receipt),
      readWork: (work) => deps.workspace.read(work, work.route),
    }),
    ...deps.placementBuild,
    "work.start": workStartExecutor(deps.workspace, deps.config),
    "page.publish": pagePublicationExecutor(productPagesRoots, origin, pageLibrary, {
      config: deps.config,
      homesServices: deps.homesServices,
      captures: deps.pictures,
    }),
  };
  for (const group of [
    podsExecutors(fleet, deps, documentMark),
    instancesExecutors(deps),
    sheetExecutors(fleet, deps, documentMark),
    catalogWorkExecutors(fleet, documentMark),
    findingsExecutors(deps.workspace, fleet, deps.config, deps.findings),
    decisionsExecutors(deps.decisions, deps.config),
    settingsFileExecutors(fleet, deps),
  ]) {
    for (const [key, cmd] of Object.entries(group)) {
      if (Object.hasOwn(native, key)) throw Error(`Command '${key}' has two implementations`);
      native[key] = cmd;
    }
  }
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
          step.contributed({ kind: op.stepKind, key, input: { input } }).pipe(
            Effect.flatMap(stepResult),
            Effect.map((result) => ({ result })),
          ),
      },
    );
  }
  for (const key of Object.keys(commands))
    if (!Object.hasOwn(native, key)) throw Error(`Semantic command '${key}' has no implementation`);

  const gatewayCache = new Map<string, CoreCommand<any, any>>();
  const resolve: CommandRuntime["resolve"] = (key, input, route) => {
    if (key === "sheet.plan" || key === "sheet.apply") {
      const work = workHandleSchema.safeParse(
        input && typeof input === "object" ? Reflect.get(input, "work") : undefined,
      );
      const product = work.success ? products.sheets.get(work.data.key.route)?.[key] : undefined;
      if (product) return product;
    }
    if (key === "work.stagePlan" || key === "work.commitPlan") {
      const parsed = commands[key].input.safeParse(input);
      if (parsed.success && parsed.data.kind !== "placement") {
        const kind = parsed.data.kind;
        const route = planRoutes.get(kind);
        if (!route)
          throw productRefusal(
            "Unknown plan kind. Choose placement or a declared Work action.",
            "input.invalid",
          );
        const verb = key === "work.stagePlan" ? route.stage : route.commit;
        const bind = (payload: Record<string, unknown>, ctx: BindContext) => {
          const cmd = resolve(verb, payload);
          return cmd
            .bind(payload, ctx)
            .pipe(Effect.map((bound) => ({ ...bound, prepared: { cmd, value: bound.prepared } })));
        };
        return defineCommand<unknown, { cmd: CoreCommand<unknown, unknown>; value: unknown }>(
          { key },
          {
            bind: (raw, ctx) =>
              Effect.gen(function* () {
                const request = yield* productDecode(commands[key].input, raw);
                if (request.kind !== kind)
                  return yield* productRefusal("The action does not match the selected plan.");
                if ("payload" in request) {
                  if ("previewRef" in request.payload)
                    return yield* productRefusal(
                      "A stage request cannot consume a plan.",
                      "input.invalid",
                    );
                  return yield* bind(request.payload, ctx);
                }
                const { mark } = yield* openProductDocument(ctx.target);
                const { plan, receipt } = yield* Work.inspectPlan(ctx, request.planId, mark);
                if (plan.kind !== kind)
                  return yield* productRefusal(
                    "The reviewed plan belongs to another action.",
                    "preview.stale",
                  );
                const payload = yield* productDecode(
                  z.record(z.string(), z.unknown()),
                  receipt.key === "work.stagePlan" ? receipt.input.payload : receipt.input,
                );
                return yield* bind(
                  { ...payload, previewRef: plan.planId },
                  { ...ctx, previewRef: plan.planId },
                );
              }),
            run: ({ cmd, value }, step) => cmd.run(value, step),
          },
        );
      }
    }
    const direct = Object.hasOwn(native, key) ? native[key] : undefined;
    if (direct) return direct;
    if (!isAnyOperationKey(key))
      throw new Refused({
        problem: "command.unknown",
        message: `Undeclared host command '${key}'`,
        status: 404,
      });
    const refusal = commandLeafRefusal(key, route);
    if (refusal) throw productRefusal(refusal, "capability.not-actionable");
    const cached = gatewayCache.get(key);
    if (cached) return cached;
    const cmd = gatewayExecutor(key, fleet, local, deps.pictures, {
      config: deps.config,
      homesServices: deps.homesServices,
    });
    gatewayCache.set(key, cmd);
    return cmd;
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
    const { route, ...replay } = options ?? {};
    const journalOptions = { id: admission.id, target: admission.target, ...replay };
    const base = Effect.try({
      try: () => resolve(admission.key, admission.input, route),
      catch: (error) =>
        error instanceof Refused
          ? error
          : new Refused({
              problem: "command.unknown",
              message: error instanceof Error ? error.message : String(error),
              status: 404,
            }),
    }).pipe(
      Effect.flatMap((cmd) => journal.execute(cmd, admission.input, by, journalOptions)),
      Effect.provideService(MachineOwner, deps.machine),
    );
    return deps.operator ? Effect.provideService(base, RevitOperatorClient, deps.operator) : base;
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
