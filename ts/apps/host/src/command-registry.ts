import { bridgeOpenModels, fileHomes } from "./file-homes.ts";
import { settingsFileExecutors } from "./settings-file-work.ts";
import { nativeReadResolveEndpoint } from "../../../packages/host-contracts/src/agent/native-read-endpoint.ts";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { isPeRouteId, linkedCatalog, matchPeRoute, peRoutes } from "@pe/product-catalog/catalog";
import { FEED_PATH } from "@pe/host-contracts/agent";
import { usesOf } from "@pe/host-contracts/agent/handle";
import { bodyOf } from "@pe/host-internal/reads/evaluator";
import { hostOffer } from "./host-ownership.ts";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { recordRead } from "./read-fences.ts";
import { readsOnly } from "./control.ts";
import type { CacheReadings } from "@pe/host-internal/sqlite";
import type { ActionJournal } from "./action-journal.ts";
import type { HostNativeRead } from "@pe/host-internal/native-read";
import {
  commandResources,
  commandReadOwnership,
  type NativeReadTerminals,
} from "./command-reads.ts";
import { workStartExecutor } from "./work-start.ts";
import { findingsExecutors } from "./slots/findings.ts";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { workIntentBoundary, workWriteBoundary } from "./work-write-boundary.ts";
import { CatalogCommand, catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import type { CommandExecutor, CommandRegistry } from "@pe/host-internal/command-executor";
import { refused } from "@pe/host-internal/command-executor";
import type { GatewayLocal } from "./gateway-actions.ts";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { familyExecutors, runPods, type FamilyActionDependencies } from "./family-actions.ts";
import { podsExecutors } from "./pods-actions.ts";
import { instancesExecutors, type InstancesActionDependencies } from "./instances-actions.ts";
import { lifetime } from "./document-lifetime.ts";
import { productExecutors } from "./product-executors.generated.ts";
import type { HostOffers } from "@pe/host-internal/product";
import { catalogWorkExecutors } from "./catalog-work-actions.ts";
import { sheetExecutors } from "./slots/sheet.ts";
import { gatewayExecutor } from "./gateway-actions.ts";
import { bootstrapExecutor } from "./bootstrap.ts";
import { pagePublicationExecutor } from "./page-publication.ts";
import { pageLibrary } from "./pages-route.ts";
import { productPagesRoots } from "./page-libraries.ts";
import { readNativeReceipt } from "./native-receipts.ts";
import { Effect } from "effect";
import type { HttpRouter } from "effect/http";
import { commandLeafRefusal } from "./bridge.ts";
import { commandCatalogAxes } from "../../../packages/host-contracts/src/agent/command-axes.ts";
import { catalogWorkSpecs, type WriteBoundaryBinding } from "@pe/host-contracts/agent";
import { commands } from "@pe/product-catalog/actions";

type HostDoorKind = "Reading" | "Act" | "Command" | "File";

// These doors admit durable commands or dispatch a caller's operation. The remaining
// non-reading Pe routes are caller-authorized acts with request-owned lifetimes.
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
  // File mounts still require their existing linked policy. They have no v1 Reading/Act/Command admission.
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

// Host-only mounts have no generated Pe policy. File is an explicit exemption from v1.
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
      // Two routes of one product share one host module, so the same definition arrives twice.
      const held = reads.get(definition.name);
      if ((held && held !== definition) || names.has(definition.name))
        throw Error(`Duplicate host read ${definition.name}`);
      names.add(definition.name);
      // A composition joins here, not at its first read: every key its contract uses has a body
      // (a route's, registered when its module loaded, or the native door's), or it does not register.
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
type CommandDependencies = FamilyActionDependencies &
  Pick<HostOffers, "projectLifetime" | "runPods"> &
  InstancesActionDependencies & {
    nativeRead?: HostNativeRead["Service"];
  };
/** The offer as this host's own executors take it: the capture store whole. */
export type Offer = ReturnType<typeof hostOffer<CacheReadings>>;
/** Composed once for this exact runtime. Invocation-local facts live only in bind/prepare. */
function commandRegistry(
  bridge: RevitBridge["Service"],
  offer: Offer,
  deps: CommandDependencies,
  local: GatewayLocal,
  origin?: () => string,
): CommandRegistry {
  const implementations: Record<string, CommandExecutor> = {
    "work.start": workStartExecutor(deps.workspace),
    "machine.bootstrap": bootstrapExecutor(),
    "page.publish": pagePublicationExecutor(
      // Every home's Pages, read at publish time: a Page is published where its folder is.
      productPagesRoots,
      // Read at publish time: the bound port is known only after the claim, and may not be 5180.
      origin ??
        (() =>
          process.env[hostProcessIdentity.hostBaseUrlVariable] ||
          hostProcessIdentity.defaultHostBaseUrl),
      pageLibrary,
      deps.pictures!,
    ),
  };
  // Product-owned sheet writes answer through the generic sheet dispatcher.
  const products = productExecutors(bridge, {
    ...deps,
    ...offer,
    runPods: (effect, options) => runPods(deps, effect, options),
    projectLifetime: async (target) => (await lifetime(bridge, target, "project")).process,
  });
  for (const group of [
    familyExecutors(offer.captures, bridge, deps),
    podsExecutors(bridge, deps),
    instancesExecutors(deps),
    products.executors,
    sheetExecutors(bridge, deps, products.sheets),
    catalogWorkExecutors(bridge, deps),
    findingsExecutors(deps.workspace, bridge),
    settingsFileExecutors(bridge),
  ]) {
    for (const [key, factory] of Object.entries(group)) {
      if (Object.hasOwn(implementations, key)) throw Error(`Command '${key}' has two executors`);
      implementations[key] = factory;
    }
  }
  const recover: NonNullable<CommandExecutor["recover"]> = async (step) => {
    // A host file or publication step has no native receipt to read; it keeps its recorded state.
    if (step.kind !== "native") return { step, evidence: { reason: "No native step" } };
    if (!step.process) throw Error("No exact native process was captured for this step");
    return readNativeReceipt(step, step.process);
  };
  // `cancelled: false` says only that Revit holds no in-flight request by this id (done, or not yet
  // sent); the saved Stop still fences the next step, so it is an answer, not a failure.
  const cancel = (requestId: string) =>
    Effect.map(
      bridge.invoke("op.cancel", { requestId }, null, undefined, { kind: "none" }, undefined),
      ({ value }) => value,
    );
  const complete = (entry: CommandExecutor, key?: string): CommandExecutor => {
    const definition = entry.definition;
    return {
      ...entry,
      definition:
        key && typeof definition === "function"
          ? (context) => catalogCommandContext.run(key, () => definition(context))
          : definition,
      bind: (context) =>
        key ? catalogCommandContext.run(key, () => entry.bind(context)) : entry.bind(context),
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
  // A preview entry with no executor of its own is the write's executor bound in its preview phase:
  // it runs the same bind/prepare and returns the sealed request without calling the write leaf.
  const ownExecutors = new Set(Object.keys(implementations));
  for (const [key, definition] of Object.entries(commands)) {
    const boundary = (definition as { writeBoundary?: WriteBoundaryBinding }).writeBoundary;
    if (boundary?.phase !== "preview" || implementations[key]) continue;
    const write = implementations[boundary.key];
    if (!write) throw Error(`Preview ${key} has no write executor ${boundary.key}`);
    implementations[key] = { ...write, definition };
  }
  // The wrap is keyed on the catalog axis, never on a definition's shape: a ModelWrite whose
  // definition carries no typed apply-phase `writeBoundary` is refused at boot instead of running unsealed.
  // Plans (Read or rolled-back TransactRead) carry the preview phase and are wrapped too; every other command is untouched.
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
    // A Work command with no seal (a SessionWrite capture) only derives its input from Work.
    const intent = "workIntent" in (typeof entry.definition === "function" ? {} : entry.definition);
    if (modelWrite !== (boundary?.phase === "apply"))
      throw Error(`${key}: the seal follows the axis; only ModelWrite has a write boundary`);
    const wrapped =
      !boundary && intent
        ? workIntentBoundary(entry, bridge, deps)
        : boundary
          ? workWriteBoundary(
              entry,
              bridge,
              deps,
              // A route-free catalog owner has no tool; its Work spec is the catalog entry's.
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
    const executor = gatewayExecutor(key, bridge, local, deps.pictures!);
    if (!linkedCatalog().entries.get(key)?.internal)
      return (implementations[key] = complete(executor, key));
    // A private leaf borrows only the catalog owner that actually submitted this admission.
    const provenance = catalogCommandContext.getStore();
    const refusal = commandLeafRefusal(key, provenance);
    return complete(
      refusal
        ? {
            ...executor,
            definition: () => {
              throw refused(refusal, "capability.not-actionable");
            },
          }
        : executor,
      provenance,
    );
  };
}

/** The HTTP host and embedded runtimes acquire the same registry and resource authority. */
export function bindCommandRuntime(
  owner: ActionJournal,
  bridge: RevitBridge["Service"],
  offer: Offer,
  deps: CommandDependencies & { nativeReads?: NativeReadTerminals },
  local: GatewayLocal,
  origin?: () => string,
): void {
  const owned = commandReadOwnership(deps.nativeRead, deps.nativeReads);
  owner.bindCommands({
    ...commandResources(bridge, deps, async (id) => (await owner.list(undefined, id))[0]),
    readOwnership: owned.readOwnership,
    // A `project:<id>` file admits through the model the bridge has open with that project home.
    admitFile: fileHomes(() => bridgeOpenModels(bridge), deps.podsRoot).admit,
    resolve: commandRegistry(
      bridge,
      offer,
      { ...deps, nativeRead: owned.nativeRead },
      local,
      origin,
    ),
  });
  // K1b: recover has no door, so the journal calls it itself: once at boot, then on each connect.
  const reconcile = (session?: string) => {
    void owner.reconcile(session).catch((error) => {
      console.warn(
        "Action journal reconciliation deferred:",
        error instanceof Error ? error.message : String(error),
      );
    });
  };
  reconcile();
  bridge.subscribe((event) => {
    if (event.kind === "connected") reconcile(event.sessionId);
  });
}
