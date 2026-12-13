import { createHash } from "node:crypto";
import { Context, Effect, Option, type FileSystem } from "effect";
import { NodeFileSystem } from "@effect/platform-node";
import type { DocumentKey, PodDraftSource, PodMemberSource } from "@pe/host-contracts/agent";
import type {
  PodMemberSaveRequest,
  PodMemberWriteRequest,
  PodMemberWritten,
} from "@pe/host-contracts/operation-types";
import { RequestIdentity, type HomeRead, type RevitFleet, type Writer } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { LocalOpError } from "@pe/host-internal/local-error";
import { productRefusal } from "@pe/host-internal/product-command";
import { readFleet } from "./fleet-helpers.ts";
import type { HomesServices } from "./home-apply.ts";
import {
  composedSpec,
  podFolder,
  runsDirectory,
  saveMember,
  writeMember,
  writeRun,
  type PodContext,
} from "./settings.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export type PodDependencies = {
  podsRoot?: string;
  homeRead?: HomeRead["Service"];
  homesServices?: Context.Context<HomesServices>;
};

/** Run one Pod filesystem Effect with `NodeFileSystem` and map errors into typed `Refused`. */
export const runPodFs = <A>(
  effect: Effect.Effect<A, unknown, FileSystem.FileSystem>,
  problem = "pod.fs",
) =>
  effect.pipe(
    Effect.provide(NodeFileSystem.layer),
    Effect.mapError((error) => {
      if (error instanceof LocalOpError)
        return productRefusal(error.message, problem, error.statusCode ?? 409);
      return productRefusal(error instanceof Error ? error.message : String(error), problem);
    }),
  );

/**
 * The run output a command declares and a native run writes: `state\Runs\<pod-id>`, or `_no-pod`
 * for a supplied draft (homes freeze shape 7). Pure: no write, and no pod is copied anywhere. The
 * pod must exist; its home does not matter, because a run never lands in a home.
 */
export const sourceRunDirectory = Effect.fnUntraced(function* (
  pod: string | null | undefined,
  pods: PodContext,
) {
  if (pod) yield* podFolder(pod, pods);
  return runsDirectory(pod, pods);
});

/** A conditional member write that refused wrote nothing: a clean refusal, never an unknown effect. */
export const writeMemberOnce = (
  request: PodMemberWriteRequest | PodMemberSaveRequest,
  pods: PodContext,
  by: Writer,
) =>
  runPodFs(
    ("expectedSha256" in request ? saveMember(request, pods) : writeMember(request, pods)).pipe(
      Effect.provideService(RequestIdentity, by),
    ),
    "pod.member.write",
  );

/**
 * The composed member as authored, and the exact root and dependency bytes that one composition read.
 * Native family and schedule runs keep those bytes with the composed spec.
 */
export const sealPodSpec = Effect.fnUntraced(function* (
  member: PodMemberSource | PodDraftSource,
  pods: PodContext,
) {
  const { spec, source, dependencies } = yield* composedSpec(member, pods);
  return {
    specJson: spec,
    source: { root: { ...source }, dependencies: dependencies.map((item) => ({ ...item })) },
  };
});

/** Document-scoped Pod context (target project home, booted `HomesServices`, and read-only Fleet). */
export const podContextFor = (
  deps: PodDependencies,
  fleet: RevitFleet["Service"],
  target: DocumentKey | undefined,
): Effect.Effect<PodContext> =>
  target === undefined
    ? Effect.succeed({ podsRoot: deps.podsRoot, homesServices: deps.homesServices })
    : Effect.gen(function* () {
        const project = deps.homeRead
          ? yield* deps.homeRead.projectHome(target).pipe(
              Effect.provide(FeedDepsNoopLayer),
              Effect.orElseSucceed(() => Option.none()),
            )
          : Option.none();
        return {
          ...(Option.isSome(project) ? { pointer: project.value.label } : {}),
          podsRoot: deps.podsRoot,
          homesServices: deps.homesServices,
          invokeBridge: (key: string, input: unknown) =>
            readFleet(fleet, { key: target }, key, input),
        };
      });

/**
 * A capture run's receipt. A receipt's member fields name what the run consumed; a capture consumed
 * Revit (origin Operation), so they are null. The member it wrote is its product: the run lists it
 * as `written-member.json` beside its other outputs.
 */
export const writeCaptureRun = (
  pods: PodContext,
  at: string,
  written: PodMemberWritten,
  operation: string,
  outputs: Readonly<Record<string, string>> = {},
) => {
  const files = {
    ...outputs,
    "written-member.json": `${JSON.stringify({ path: written.path, sha256: written.sha256 }, null, 2)}\n`,
  };
  return writeRun(
    written.pod,
    `${at.replace(/[:.]/g, "-")}-${digest(written.path).slice(0, 8)}`,
    {
      ...files,
      "receipt.json": `${JSON.stringify(
        {
          podId: written.pod,
          memberPath: null,
          memberSha256: null,
          origin: "Operation",
          operation,
          planHash: null,
          outcome: "Succeeded",
          outputs: Object.keys(files),
          reason: null,
        },
        null,
        2,
      )}\n`,
    },
    pods,
  );
};
