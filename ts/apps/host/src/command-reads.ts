import { Effect } from "effect";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  sameOpenFence,
  type ActionAdmission,
  type ActionNeed,
  type ActionReceipt,
  type Consumed,
  type Effect as RouteEffect,
  type ExecutionTarget,
  type FileAddress,
} from "@pe/host-contracts/agent";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import type { HostNativeRead } from "@pe/host-internal/native-read";
import {
  refused,
  type CommandFleet,
  type CommandRegistry,
  type CommandWorkReads,
} from "@pe/host-internal/product";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { NativeAnswer, RequestIdentityData } from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import type { RouteWorkspace } from "@pe/runtime";
import { get } from "./action-blobs.ts";
import { readBootstrapIdle, readBootstrapInstallation } from "./bootstrap.ts";
import { assertFresh, assertSealed, type DocumentMarks } from "./document-marks.ts";
import { runPods, type PodDependencies } from "./pod-command-helpers.ts";
import { fleetResolveSession } from "./fleet-helpers.ts";
import { isDoorFailure } from "./http-problems.ts";
import { readMachineSession, withinLifecycleCensus } from "./machine.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { readOriginalProcess } from "./native-receipts.ts";
import { type NativeReads } from "./native-reads.ts";
import { captureDirectory, listPackages, onePackage, type AdmittedPackage } from "./packages.ts";
import { createReadOwnership, type ReadOwner, type ReadOwnership } from "./reads/read-ownership.ts";
import { documentCensus } from "./sdk-document-identity.ts";
import { readMember, readMemberPod } from "./settings.ts";

/** Resource I/O only. Control hooks belong to the stable registry entries. */
export interface CommandResources {
  readonly readOwnership?: ReadOwnership;
  work?: RouteWorkspace;
  workReads?: (admission: ActionAdmission) => CommandWorkReads;
  probe(
    dependency: Exclude<Consumed, { kind: "work" }>,
    moment?: string,
    pass?: object,
  ): Promise<unknown>;
  target?(target: ExecutionTarget, needs: ActionNeed): Promise<string | null | void>;
  effectPath?(effect: Extract<RouteEffect, { kind: "member" }>): Promise<string | undefined>;
  admitFile?: (file: FileAddress) => Promise<string | null>;
}

interface CommandEnvironment extends CommandResources {
  resolve: CommandRegistry;
}

export type NativeReadTerminals =
  | Pick<NativeReads["Service"], "state" | "settle">
  | { readonly kind: "recorded" };

/** The command's Promise boundary owns read leases; NativeReads owns native terminal evidence. */
export function commandReadOwnership(
  native: HostNativeRead["Service"] | undefined,
  terminals: NativeReadTerminals | undefined,
) {
  if (native && !terminals) throw Error("Native read service requires terminal observation");
  const live = terminals && !("kind" in terminals) ? terminals : undefined;
  const owners = new WeakMap<RequestIdentityData, ReadOwner>();
  const lifetime = createReadOwnership({
    native: async (identity, key, input, signal) => {
      if (!native) throw Error("Native read service is unavailable");
      // effect-edge: island, phase 5
      const result = await Effect.runPromise(
        native
          .read({ key, input, scope: identity.scope })
          .pipe(Effect.provideService(RequestIdentity, identity), Effect.result),
        { signal },
      );
      if (result._tag === "Failure") throw result.failure;
      return result.success as NativeAnswer<OpResponseOf<typeof key>>;
    },
    state: (identity) =>
      live?.state(identity) ?? { kind: "settled", requiredDescendants: [], evidence: [] },
    settle: async (identity) =>
      live
        ? // effect-edge: island, phase 5
          Effect.runPromise(live.settle(identity))
        : { kind: "settled", requiredDescendants: [], evidence: [] },
  });
  const readOwnership = {
    ...lifetime,
    open(identity: RequestIdentityData) {
      const owner = lifetime.open(identity);
      owners.set(identity, owner);
      return owner;
    },
  };
  const nativeRead: HostNativeRead["Service"] | undefined = native && {
    resolve: native.resolve,
    read: (request) =>
      Effect.gen(function* () {
        const identity = yield* RequestIdentity;
        const owner = owners.get(identity);
        if (!owner) return yield* native.read(request);
        const readOwned = owner.native as (
          key: string,
          input: unknown,
        ) => Promise<NativeAnswer<unknown>>;
        return (yield* Effect.tryPromise({
          try: () => readOwned(request.key, request.input),
          catch: (error) =>
            isDoorFailure(error)
              ? error
              : new InvalidRead({ message: String(error), status: 503, problem: "read.owner" }),
        })) as NativeAnswer<import("effect").Schema.Json>;
      }),
  };
  return { readOwnership, nativeRead };
}

/** One gate pass's Pod reads, by Pod id; a pass is garbage once its gate returns. */
const podReads = new WeakMap<object, Map<string, Promise<AdmittedPackage>>>();

export type CommandResourceDependencies = PodDependencies & {
  workspace?: RouteWorkspace;
  workReads?: (admission: ActionAdmission) => CommandWorkReads;
  marks?: DocumentMarks;
  config?: DesktopHostConfigValue;
};

/** Current resource facts only. `@pe/host-core` `ActionJournal` owns comparisons and every async fence. */
export function commandResources(
  fleet: Pick<CommandFleet, "roster">,
  deps: CommandResourceDependencies,
  readReceipt: (id: string) => Promise<ActionReceipt | undefined>,
): CommandResources {
  return {
    work: deps.workspace,
    workReads: deps.workReads,
    async effectPath(effect) {
      const listing = await listPackages({ podsRoots: deps.podsRoot });
      if (listing.unreadable.length)
        throw Error("Cannot resolve member effects against an unreadable Pod catalog");
      if (!listing.packages.some((pod) => pod.id === effect.pod)) return undefined;
      return join(onePackage(listing, effect.pod).directory, effect.path);
    },
    async target(target, _needs) {
      if (target.kind !== "document" && target.kind !== "session") return;
      if (target.kind === "session") {
        // effect-edge: island, phase 5
        await Effect.runPromise(fleetResolveSession(fleet, { session: target.session }));
        return;
      }
      // effect-edge: island, phase 5
      const roster = await Effect.runPromise(fleet.roster);
      const documents = roster.documents.filter(
        (doc) =>
          doc.act.key === target.key &&
          (target.session === undefined || doc.sessionId === target.session),
      );
      const [document] = documents;
      if (documents.length > 1) throw refused("The document key is ambiguous", "ambiguous");
      if (!document) throw refused("The document key is closed", "document-closed");
      if ("fence" in target && !sameOpenFence(document.act.fence, target.fence))
        throw refused("The document execution fence is stale", "stale-fence");
      return document.act.key;
    },
    async probe(dependency, moment, pass) {
      switch (dependency.kind) {
        case "receipt": {
          const current = await readReceipt(dependency.probe.id);
          return !!current && current.key === dependency.probe.key && current.state === "succeeded";
        }
        case "capture":
          return createHash("sha256")
            .update(await get(dependency.probe.blob))
            .digest("hex");
        case "file":
          if (dependency.blob)
            return createHash("sha256")
              .update(await get(dependency.blob))
              .digest("hex");
          return readFile(dependency.probe.path).then(
            (bytes) => createHash("sha256").update(bytes).digest("hex"),
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            },
          );
        case "sdk-installation":
          return readBootstrapInstallation(dependency.probe.year);
        case "sdk-idle":
          return readBootstrapIdle();
        case "member": {
          const ctx = { podsRoot: deps.podsRoot };
          let pods = pass && podReads.get(pass);
          if (pass && !pods) podReads.set(pass, (pods = new Map()));
          let pod = pods?.get(dependency.probe.pod);
          if (!pod) {
            pod = runPods(deps, readMemberPod(dependency.probe.pod, ctx, true));
            pods?.set(dependency.probe.pod, pod);
          }
          return pod
            .then((admitted) => runPods(deps, readMember(dependency.probe, ctx, admitted)))
            .then(
              (value) => value.sha256,
              (error: { statusCode?: number }) => {
                if (error.statusCode === 404) return null;
                throw error;
              },
            );
        }
        case "document-mark":
          if ("sealed" in dependency.probe)
            await assertSealed(deps.marks!, dependency.probe.key, dependency.probe.sealed);
          else assertFresh(deps.marks!, dependency.probe.key, dependency.probe.takenAt);
          return true;
        case "incarnation": {
          const sdkProof = moment === undefined || moment === "admit" || moment === "dispatch";
          const target = dependency.probe.target;
          const config = deps.config ?? resolveDesktopHostConfig();
          const readProcess = (signal?: AbortSignal) =>
            // effect-edge: island, phase 5
            Effect.runPromise(
              readOriginalProcess(
                dependency.probe.process.pid,
                dependency.probe.process.processStartUtc,
              ).pipe(Effect.provideService(DesktopHostConfig, config)),
              signal ? { signal } : undefined,
            );
          const actual = sdkProof
            ? await (target.kind === "sdk-session"
                ? withinLifecycleCensus(readProcess)
                : readProcess())
            : dependency.probe.process;
          if (target.kind === "document") {
            // effect-edge: island, phase 5
            const roster = await Effect.runPromise(fleet.roster);
            if (
              !roster.sessions.some(
                (session) =>
                  session.process.id === actual.pid &&
                  session.process.startUtcUnixMs === Date.parse(actual.processStartUtc),
              )
            )
              throw Error(
                "Original process incarnation or document lifetime is no longer available",
              );
          } else if (target.kind === "session") {
            // effect-edge: island, phase 5
            const resolved = await Effect.runPromise(
              fleetResolveSession(fleet, { session: target.session }),
            );
            if (
              resolved.processId !== actual.pid ||
              resolved.processStartUtcUnixMs !== Date.parse(actual.processStartUtc)
            )
              throw Error(
                "Original process incarnation or document lifetime is no longer available",
              );
          }
          return true;
        }
        case "census": {
          if (dependency.probe.process) {
            const session = await readMachineSession(dependency.probe.process);
            if (!session.documents) throw Error("SDK document census unavailable");
            return documentCensus(session.attachment?.documents ?? session.documents);
          }
          // effect-edge: island, phase 5
          const resolved = await Effect.runPromise(
            fleetResolveSession(fleet, { session: dependency.probe.session }),
          );
          return documentCensus(
            resolved.documents.map((doc) => ({
              openId: doc.act.fence.openId,
              key: doc.act.key,
              title: doc.title,
            })),
          );
        }
        case "directory":
          return directorySnapshot(await captureDirectory(dependency.probe.path));
        case "catalog": {
          const listing = await listPackages({ podsRoots: deps.podsRoot });
          if (listing.unreadable.length)
            throw Error("Cannot verify an unreadable Pod dependency catalog");
          return listing.packages
            .map((pod) => ({
              id: pod.id,
              members: pod.members.map((member) => ({ path: member.path, sha256: member.sha256 })),
            }))
            .sort((a, b) => a.id.localeCompare(b.id));
        }
      }
    },
  };
}

/** Directory freshness is membership/content/diagnostics, not duplicated file payload bytes. */
export const directorySnapshot = (captured: Awaited<ReturnType<typeof captureDirectory>>) => ({
  members: captured.members.map(({ path, sha256 }) => ({ path, sha256 })),
  diagnostics: captured.diagnostics,
});
