import type { FamiliesReader } from "@pe/families/host";
import { NodeFileSystem } from "@effect/platform-node";
import {
  workHandleSchema,
  type ActionAdmission,
  type ActionReceipt,
} from "@pe/host-contracts/agent";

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
  type Command as CoreCommand,
  type Sha256,
  type Writer,
} from "@pe/host-core";
import type { HostOffer, HostOffers } from "@pe/host-internal/product";
import { commands } from "@pe/product-catalog/actions";
import { operationPolicies } from "@pe/product-catalog/catalog";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { Context, Effect, Scope, Stream, type FileSystem } from "effect";

import { resolve as absolutePath } from "node:path";
import { catalogWorkExecutors } from "./catalog-work-actions.ts";
import type { RouteWorkspace } from "@pe/runtime";
import {
  commandLeafRefusal,
  fleetCurrentDocument,
  fleetLifetime,
  type LeafRoute,
} from "./fleet-helpers.ts";
import type { PictureCaptureStore } from "./captures-route.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import type { HomesServices } from "./home-apply.ts";
import { gatewayExecutor, type GatewayLocal } from "./gateway-actions.ts";
import { RevitOperatorClient } from "./local/revit-transport.ts";
import { MachineOwner } from "./machine.ts";
import { instancesExecutors, type InstancesActionDependencies } from "./instances-actions.ts";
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

export { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";

export const operationDeclaration = (key: string) =>
  Object.hasOwn(operationPolicies, key) ? operationPolicies[key] : undefined;

type CommandDependencies = PodDependencies &
  Pick<HostOffers, "rhvac" | "readings"> & {
    nativeRead: RevitRead["Service"];
  } & InstancesActionDependencies & {
    machine: MachineOwner["Service"];
    families?: FamiliesReader["Service"];
    pictures: PictureCaptureStore["Service"];
    workspace: RouteWorkspace;
    placementBuild: Effect.Success<
      typeof import("./local/build-dispatch.ts").dispatchPlacementBuild
    >;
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
    next: { kind: "internal" },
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
    "placement.build.apply": deps.placementBuild,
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
    const direct = Object.hasOwn(native, key) ? native[key] : undefined;
    if (direct) return direct;
    if (!isAnyOperationKey(key))
      throw new Refused({
        next: { kind: "again" },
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
              next: { kind: "again" },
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
