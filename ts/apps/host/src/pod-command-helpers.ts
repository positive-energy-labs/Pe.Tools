import { createHash } from "node:crypto";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, type FileSystem } from "effect";
import { z } from "zod";
import type {
  DocumentActTarget,
  DocumentKey,
  PodDraftSource,
  PodMemberSource,
} from "@pe/agent-contracts";
import type {
  HostSessionScope,
  PodMemberSaveRequest,
  PodMemberWriteRequest,
  PodMemberWritten,
} from "@pe/host-contracts/operation-types";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import type { RevitBridge } from "@pe/host-internal/bridge";
import {
  actFor,
  io,
  nativeStep,
  refused,
  StepFailure,
  type CommandContext,
} from "@pe/host-internal/command-executor";
import { LocalOpError } from "@pe/host-internal/local-error";
import type { RunPods } from "@pe/host-internal/pod-runner";
import { targetHomes } from "@pe/host-internal/target-homes";
import { readBridge } from "./bridge.ts";
import { lifetime } from "./document-lifetime.ts";
import type { NativeProcess, SdkReceiptReader } from "./native-receipts.ts";
import { sdkSession } from "./sdk-session.ts";
import {
  composedSpec,
  podFolder,
  runsDirectory,
  saveMember,
  writeMember,
  writeRun,
  type PodContext,
} from "./settings.ts";

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export type PodDependencies = {
  podsRoot?: string;
  runPods?: RunPods;
};

/** Pod I/O runs against the product Pods root unless an owner (the demo lane) supplies its own. */
export const runPods = <A, E>(
  deps: PodDependencies,
  effect: Effect.Effect<A, E, FileSystem.FileSystem>,
  options?: { signal?: AbortSignal },
) =>
  deps.runPods
    ? deps.runPods(effect, options)
    : // effect-edge: island, phase 5
      Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)), options);

/**
 * The run output a command declares and a native run writes: `state\Runs\<pod-id>`, or `_no-pod`
 * for a supplied draft (homes freeze shape 7). Pure: no write, and no pod is copied anywhere. The
 * pod must exist; its home does not matter, because a run never lands in a home.
 */
export const sourceRunDirectory = async (
  pod: string | null | undefined,
  deps: PodDependencies,
  pods: PodContext = { podsRoot: deps.podsRoot },
) => {
  if (pod) await runPods(deps, podFolder(pod, pods));
  return runsDirectory(pod, pods);
};

/** A conditional member write that refused wrote nothing: a clean refusal, never an unknown effect. */
export const writeMemberOnce = (
  deps: PodDependencies,
  request: PodMemberWriteRequest | PodMemberSaveRequest,
  pods: PodContext,
): Promise<PodMemberWritten> =>
  runPods(
    deps,
    "expectedSha256" in request ? saveMember(request, pods) : writeMember(request, pods),
  ).catch((error: unknown) => {
    if (error instanceof LocalOpError && error.statusCode === 409)
      throw new StepFailure(error.message, 409, "refused");
    throw error;
  });

/** The `$schema` a family member carries: the library path, no origin. C# owns the shape (`SettingsSchemaUrl.Path`). */
const familyModelSchema = "/schemas/settings/FamilyFoundry/models.json";
export const familyPatchSchema = "/schemas/settings/FamilyFoundry/patches.json";

/**
 * The composed member as authored, and the exact root and dependency bytes that one composition read.
 * A native run keeps those bytes; the C# family edge reads the spec's `$schema`.
 */
export const familySpec = async (
  deps: PodDependencies,
  member: PodMemberSource | PodDraftSource,
  pods: PodContext,
) => {
  const { spec, source, dependencies } = await runPods(deps, composedSpec(member, pods));
  return {
    specJson: spec,
    source: { root: { ...source }, dependencies: dependencies.map((item) => ({ ...item })) },
  };
};

const capturedModelSchema = z.looseObject({ unmodeled: z.array(z.unknown()).optional() });

/**
 * A captured family model becomes a member that says what it is. `unmodeled` is what the engine
 * saw and cannot execute; it is evidence, so it leaves the member and lands in the capture's run
 * (user verdict 2026-09-17). A member that kept it would fail its own plan.
 */
export const familyMember = (modelJson: string) => {
  const { unmodeled = [], ...model } = capturedModelSchema.parse(JSON.parse(modelJson));
  return {
    content: `${JSON.stringify({ $schema: familyModelSchema, ...model }, null, 2)}\n`,
    unmodeled,
  };
};

/** Document-scoped Pod context (target homes + read-only bridge composition). */
const podContext = (
  deps: PodDependencies,
  bridge: RevitBridge["Service"],
  target?: DocumentKey,
): Effect.Effect<PodContext> =>
  targetHomes(bridge, { documentKey: target }).pipe(
    Effect.map((resolved) => ({
      ...resolved,
      podsRoot: deps.podsRoot,
      ...(target
        ? {
            invokeBridge: (key: string, input: unknown) =>
              readBridge(bridge, { key: target }, key, input),
          }
        : {}),
    })),
  );

/** A session-less host composes schema-only; it never pretends a bridge is there. */
export const scopePodContext = Effect.fnUntraced(function* (
  bridge: RevitBridge["Service"],
  scope: HostSessionScope | undefined,
) {
  if (!scope?.session && !scope?.bridgeSessionId) return {} satisfies PodContext;
  const session = yield* sdkSession(bridge, scope);
  if (!session.connected || !session.sessionId) return {} satisfies PodContext;
  return {
    invokeBridge: (key, payload) =>
      // Pod composition reads only (`pod.member.compose`, `settings.*`): no act.
      bridge
        .invoke(key, payload, null, session.sessionId, { kind: "none" }, undefined)
        .pipe(Effect.map((result) => result.value)),
  } satisfies PodContext;
});

/**
 * A capture run's receipt. A receipt's member fields name what the run consumed; a capture consumed
 * Revit (origin Operation), so they are null. The member it wrote is its product: the run lists it
 * as `written-member.json` beside its other outputs.
 */
export const writeCaptureRun = (
  deps: PodDependencies,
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
  return runPods(
    deps,
    writeRun(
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
    ),
  );
};

/** Shared native-step and Pod-capture runtime used by family-actions and pods-actions. */
export function createPodNativeRuntime(
  bridge: RevitBridge["Service"],
  deps: PodDependencies & { sdk?: SdkReceiptReader } = {},
) {
  const podsFor = (ctx: CommandContext) =>
    runPods(
      deps,
      podContext(
        deps,
        bridge,
        ctx.admission.target.kind === "document" ? ctx.admission.target.key : undefined,
      ),
    );

  const targetOf = (ctx: CommandContext) => {
    if (ctx.admission.target.kind !== "document")
      throw refused("Select an exact document lifetime");
    return ctx.admission.target.key;
  };

  /** The exact open lifetime an act was admitted on. A bare key is an address and refuses (ADR 0060). */
  const lifetimeOf = (ctx: CommandContext): DocumentActTarget => {
    const target = ctx.admission.target;
    if (target.kind !== "document" || !("fence" in target))
      throw refused("Select an exact document lifetime", "missing");
    return { key: target.key, fence: target.fence };
  };

  const nativeBinding = async (ctx: CommandContext, requiredKind: true | "project" = "project") => {
    const act = lifetimeOf(ctx);
    const selected = ctx.admission.target;
    const { session, process } = await lifetime(
      bridge,
      selected.kind === "document" ? { ...act, session: selected.session } : act,
      requiredKind,
      deps,
    );
    return {
      target: act.key,
      act,
      session,
      process,
      consumes: [
        {
          kind: "incarnation" as const,
          probe: {
            target: { kind: "document" as const, ...act, session: session.sessionId },
            process,
          },
          expected: true as const,
        },
      ],
    };
  };

  const invokeNative = (
    ctx: CommandContext,
    execution: ActionExecution,
    key: string,
    prepared: { input: unknown; process: NativeProcess },
    check?: (result: unknown) => void,
  ) =>
    execution.step(
      "native",
      key,
      prepared.input,
      (id) =>
        nativeStep(bridge, { key: targetOf(ctx), act: actFor(ctx, key) }, key, prepared.input, id),
      { process: prepared.process, ...(check ? { check } : {}) },
    );

  const captureBind = async (
    ctx: CommandContext,
    requiredKind: true | "project",
    pod: string,
    path?: string,
  ) => {
    const [bound, pods] = await Promise.all([nativeBinding(ctx, requiredKind), podsFor(ctx)]);
    const runDir = await sourceRunDirectory(pod, deps, pods);
    return {
      process: bound.process,
      consumes: bound.consumes,
      effects: [
        ...(path ? [{ kind: "member" as const, pod, path }] : []),
        { kind: "directory" as const, path: runDir.path },
      ],
    };
  };

  const fileCapturedMember = (
    ctx: CommandContext,
    execution: ActionExecution,
    pod: string,
    path: string,
    content: string,
    at: string,
    operation: string,
    outputs: Readonly<Record<string, string>> = {},
  ) =>
    Effect.gen(function* () {
      const request = { pod, path, content };
      const pods = yield* io(() => podsFor(ctx));
      const written = yield* execution.step("file", "pod.member.write", request, () =>
        io(() => writeMemberOnce(deps, request, pods)),
      );
      const run = yield* io(() => writeCaptureRun(deps, pods, at, written, operation, outputs));
      return { member: { pod: written.pod, path: written.path, sha256: written.sha256 }, run };
    });

  return {
    podsFor,
    targetOf,
    lifetimeOf,
    nativeBinding,
    invokeNative,
    captureBind,
    fileCapturedMember,
  };
}
