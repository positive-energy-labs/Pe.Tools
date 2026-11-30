import { get } from "./action-blobs.ts";
import { readSdk, SdkSession } from "./sdk-session.ts";
import { Effect } from "effect";
import type { CommandResources } from "./command-executor.ts";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { runPods, type FamilyActionDependencies } from "./family-actions.ts";
import { assertFresh, assertSealed } from "./document-marks.ts";
import { readOriginalProcess } from "./native-receipts.ts";
import { readMember, readMemberPod } from "./settings.ts";
import { captureDirectory, listPackages } from "./packages.ts";
import { documentCensus } from "./sdk-document-identity.ts";
import { readMachineSession, withinLifecycleCensus } from "./machine.ts";
import { onePackage, type AdmittedPackage } from "./packages.ts";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolveDocumentAct, sameOpenFence, type ActionReceipt } from "@pe/agent-contracts";
import { refused } from "@pe/host-internal/command-executor";
import { readBootstrapIdle, readBootstrapInstallation } from "./bootstrap.ts";
import type { HostNativeRead } from "@pe/host-internal/native-read";
import type { RequestIdentityData, NativeAnswer } from "@pe/host-internal/request-contracts";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { type NativeReads } from "./native-reads.ts";
import { isDoorFailure } from "./http-problems.ts";
import { createReadOwnership, type ReadOwner } from "./reads/read-ownership.ts";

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
      // Cancellation detaches this read lease, never native cleanup.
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
    // No NativeReads exists on a recording lane: it dispatched no native work to clean up.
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
        // ReadOwner's port admits again under the captured scope, never the supplied target.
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

/** Current resource facts only. ActionJournal owns comparisons and every async fence. */
export function commandResources(
  bridge: RevitBridge["Service"],
  deps: FamilyActionDependencies,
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
    async target(target, needs) {
      if (target.kind !== "document" && target.kind !== "session") return;
      if (target.kind === "session") {
        await runPods(deps, SdkSession.resolve(bridge, { session: target.session }));
        return;
      }
      // Only first admission probes this snapshot. An exact act needs its row to be present.
      // A key-only address still needs one row to resolve.
      const rosters = await runPods(
        deps,
        Effect.map(bridge.list, (sockets) =>
          sockets
            .filter(
              (socket) =>
                socket.connected &&
                (target.session === undefined || socket.sessionId === target.session),
            )
            .map((socket) =>
              (socket.state?.openDocuments ?? []).filter((doc) => doc.key === target.key),
            ),
        ),
      );
      const documents = rosters.flat();
      const [document] = documents;
      if (documents.length > 1) throw refused("The document key is ambiguous", "ambiguous");
      if (!document) throw refused("The document key is closed", "document-closed");
      if ("fence" in target && (!document.fence || !sameOpenFence(document.fence, target.fence)))
        throw refused("The document execution fence is stale", "stale-fence");
      if (
        (needs === "project-document" && document.isFamilyDocument) ||
        (needs === "family-document" && !document.isFamilyDocument)
      )
        throw Error("Target document lifetime or kind differs from the command contract");
      return document.key ?? null;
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
          // Bytes retained at admission are the input (cdb265c9): the path is not read again, so an
          // edit to it after admission changes nothing. A file with no retained bytes is still re-read.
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
          return readBootstrapInstallation(dependency.probe.year, deps.sdk);
        case "sdk-idle":
          return readBootstrapIdle(deps.sdk);
        case "member": {
          // One gate pass captures a Pod once, scoped to its members plus every manifest identity (D22). A gate runs at
          // every async boundary, and a member read was a discovery of every Pod in the home: per
          // member, 34 scripts in a 35-Pod home cost 115 s a gate, and per pass still 3.4 s. Each
          // pass still reads the disk afresh, and a probe outside a pass shares nothing.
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
          // One gate runs at every async boundary of an action (about nine for a script), and the SDK
          // reading spawns `pe-revit session list --pid`. The SDK proves it at the first gate and at the last
          // one before dispatch. Between them the selected bridge attachment proves the process and
          // exact document lifetime. A missing moment is the strongest reading.
          const sdkProof = moment === undefined || moment === "admit" || moment === "dispatch";
          const target = dependency.probe.target;
          const readProcess = (signal?: AbortSignal) =>
            readOriginalProcess(
              dependency.probe.process.pid,
              dependency.probe.process.processStartUtc,
              signal ? (args) => (deps.sdk ?? readSdk)(args, signal) : deps.sdk,
            );
          const actual = sdkProof
            ? await (target.kind === "sdk-session"
                ? withinLifecycleCensus(readProcess)
                : readProcess())
            : dependency.probe.process;
          if (target.kind === "document") {
            if (!target.session || !("fence" in target))
              throw refused(
                "The document dependency lacks a bound attachment and fence",
                "missing",
              );
            const session = await runPods(
              deps,
              SdkSession.resolve(bridge, { session: target.session }).pipe(
                Effect.orElseSucceed(() => undefined),
              ),
            );
            if (
              !session?.connected ||
              session.processId !== actual.pid ||
              session.processStartUtcUnixMs !== Date.parse(actual.processStartUtc)
            )
              throw refused(
                "Original process incarnation or document lifetime is no longer available",
              );
            const resolution = resolveDocumentAct(
              { key: target.key, fence: target.fence },
              session.state?.openDocuments ?? [],
            );
            if (resolution.kind !== "resolved")
              throw refused("The bound document lifetime is no longer available", resolution.kind);
          } else if (target.kind === "session") {
            const session = await runPods(
              deps,
              SdkSession.resolve(bridge, { session: target.session }),
            );
            if (
              session.processId !== actual.pid ||
              session.processStartUtcUnixMs !== Date.parse(actual.processStartUtc)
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
          const session = await runPods(
            deps,
            SdkSession.resolve(bridge, { session: dependency.probe.session }),
          );
          if (!session.state) throw Error("Document census unavailable");
          return documentCensus(session.state.openDocuments);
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
