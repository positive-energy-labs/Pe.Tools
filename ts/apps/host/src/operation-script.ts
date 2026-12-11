import {
  scriptPodMemberBounds,
  scriptPodSourceBounds,
  type ScriptingExecute,
} from "@pe/host-contracts/generated";
import {
  capturePackage,
  isCompilerInput,
  isCompilerSource,
  isPackageMember,
  listPackages,
  productPodsRoots,
} from "./packages.ts";
import { parseContributionKey } from "@pe/host-contracts/agent";
import {
  CommandRejected,
  StepFailure,
  nativeStep,
  refused,
  io,
} from "@pe/host-internal/command-executor";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { podModelSchema, wrongPodModel } from "./pod-model.ts";
import { projectPodIds, requirePackageEnabled } from "./package-lifecycle.ts";
import {
  PackageDiscoveryExceeded,
  requireIndexedPackageAvailable,
  requireKnownPackageIdentity,
} from "./pod-capture.ts";

/** Resolve one declared Do script and freeze its admitted source and mode together. */
export async function resolvePodActScript(key: string, page?: string, pointer?: string | null) {
  const ref = parseContributionKey(key);
  if (ref?.kind !== "script") return undefined;
  const podsRoots = productPodsRoots(pointer);
  const listing = await listPackages({ podsRoots, packageId: ref.packageId });
  const [pod, ...duplicates] = listing.packages.filter((entry) => entry.id === ref.packageId);
  // A slow home never refuses a found Pod; only a miss needs every home's identity.
  if (!pod) requireKnownPackageIdentity(listing);
  if (duplicates.length || pod?.diagnostics.some((issue) => issue.severity === "error"))
    return undefined;
  const script = pod?.contributions.find((entry) => entry.kind === "script" && entry.key === key);
  if (!pod || !script) {
    const pageRef = page ? parseContributionKey(page) : undefined;
    const prefix =
      pageRef?.kind === "page" && pageRef.packageId === ref.packageId ? `${pageRef.path}/` : "";
    const alternate =
      prefix && (ref.path.startsWith(prefix) ? ref.path.slice(prefix.length) : prefix + ref.path);
    const declared =
      alternate &&
      pod?.contributions.some(
        (entry) => entry.kind === "script" && entry.key === `script:@${ref.packageId}/${alternate}`,
      );
    const hint = declared
      ? `did you mean /${alternate}?`
      : `declare ${ref.path} in pod.json entrypoints.`;
    return { problem: `${key} is no declared script of an admitted package; ${hint}` };
  }
  await requirePackageEnabled(pod.id, podsRoots, await projectPodIds(pointer));
  const { sourceBundle } = await capturePackage(pod);
  return { sourceBundle, mode: script.mode };
}

export const sourceBundleSchema = z.object({
  files: z.array(z.object({ path: z.string(), bytesBase64: z.string() })),
});

/** One sentence for both doors that refuse a script with no exact document: this one and `/call`'s admission. */
export const scriptNeedsDocument =
  "A script run needs one exact open document target; choose a document before running it.";

/** Every Pod script door reaches this sealed bundle and exact target immediately before execution. */
export function runPodScript(
  bridge: RevitBridge["Service"],
  /** The run's exact act: its key says where, its fence says which open lifetime. */
  target: { act: import("@pe/host-contracts/agent").DocumentActTarget; session?: string },
  input: Record<string, unknown>,
  requestId: string,
) {
  const step = { key: target.act.key, act: target.act, session: target.session };
  return Effect.gen(function* () {
    const captured =
      input.sourcePath != null
        ? yield* io(() => freezeScript(input)).pipe(
            Effect.mapError((error) =>
              error instanceof PackageDiscoveryExceeded
                ? new CommandRejected(
                    { kind: "domain", code: error.code, message: error.message },
                    503,
                  )
                : error instanceof CommandRejected
                  ? error
                  : refused(error instanceof Error ? error.message : String(error)),
            ),
          )
        : undefined;
    const sealedInput = captured ? { ...input, sourceBundle: captured.sourceBundle } : input;
    const model = yield* Effect.try({
      try: () => {
        const bundle = sourceBundleSchema.nullish().parse(sealedInput.sourceBundle);
        const manifest = bundle?.files.find((file) => file.path === "pod.json");
        if (!manifest) return undefined;
        const raw = JSON.parse(
          Buffer.from(manifest.bytesBase64, "base64")
            .toString("utf8")
            .replace(/^\uFEFF/, ""),
        );
        return raw.for === undefined ? undefined : podModelSchema.parse(raw.for);
      },
      catch: () =>
        new CommandRejected(
          {
            kind: "domain",
            code: "script.input",
            message: "Invalid Pod source bundle or model declaration",
          },
          400,
        ),
    });
    if (model) {
      const detail = yield* nativeStep(bridge, step, "revit.detail.elements", {
        query: {
          kind: "ElementReferences",
          elementIds: model.probes.map((probe) => probe.elementId),
        },
      });
      const message = wrongPodModel(model, detail);
      if (message) return yield* Effect.fail(refused(message, "wrong-model"));
    }
    return yield* nativeStep(bridge, step, "scripting.execute", sealedInput, requestId);
  });
}

export function requireScriptSuccess(value: unknown): void {
  const status = value && typeof value === "object" && "status" in value ? value.status : undefined;
  if (status === "Succeeded") return;
  // The first Error diagnostic's first line is what failed (a runtime one is the exception's type and
  // message; its stack starts on the next line). Nothing else of the result goes into the error text.
  const diagnostics: unknown[] =
    value && typeof value === "object" && "diagnostics" in value && Array.isArray(value.diagnostics)
      ? value.diagnostics
      : [];
  const first = diagnostics.find(
    (entry): entry is { message: string } =>
      !!entry &&
      typeof entry === "object" &&
      "severity" in entry &&
      entry.severity === "Error" &&
      "message" in entry &&
      typeof entry.message === "string",
  );
  const cause = first?.message.split(/\r?\n/, 1)[0]?.trim().slice(0, 300);
  throw new StepFailure(
    `Script execution ${typeof status === "string" ? status : "returned no valid status"}${cause ? `: ${cause}` : ""}`,
    status === "Cancelled" ? 499 : 422,
    status === "Cancelled" ? "cancelled" : "failed",
    value,
  );
}

/**
 * The frozen files one run reads: the manifest and project, its entrypoint, and every `.cs` beside it.
 * Native compiles a `.csx` only as the entrypoint being run (`ScriptPodSourceNormalizer.Normalize`,
 * contract C1), so another entrypoint's `.csx` is no input of this run and an edit to it stales
 * nothing here. The bundle still carries every script: native preparation refuses a Pod whose
 * declared entrypoint has no file. The entrypoint matches as native matches it.
 */
export const scriptRunInputs = <F extends { path: string }>(
  files: readonly F[],
  sourcePath: unknown,
): F[] => {
  const entrypoint = String(sourcePath).replaceAll("\\", "/").trim().toLowerCase();
  return files.filter(
    (file) => !/\.csx$/i.test(file.path) || file.path.toLowerCase() === entrypoint,
  );
};

/** The member facts one script run of `pod` consumes: what the journal's gate re-reads. */
export const scriptMemberFacts = (
  pod: string,
  files: readonly { path: string; bytesBase64: string }[],
  sourcePath: unknown,
) =>
  scriptRunInputs(files, sourcePath).map((file) => ({
    kind: "member" as const,
    probe: { pod, path: file.path },
    expected: createHash("sha256").update(Buffer.from(file.bytesBase64, "base64")).digest("hex"),
  }));

type FrozenScript = { sourceBundle: ScriptingExecute.Req.ScriptPodSourceBundle };

// Capture is the only mutable-filesystem read for one admitted execution. Native preparation owns
// manifest rules, composition, integrity, and identity over these captured bytes.
export async function freezeScript(
  input: Record<string, unknown>,
): Promise<FrozenScript | undefined> {
  if (input.sourcePath == null) return undefined;
  if (input.sourceBundle != null) {
    const sourceBundle = structuredClone(
      input.sourceBundle,
    ) as ScriptingExecute.Req.ScriptPodSourceBundle;
    const manifest = sourceBundle.files?.find((file) => file.path === "pod.json");
    if (manifest) {
      let id: unknown;
      try {
        id = JSON.parse(
          Buffer.from(manifest.bytesBase64, "base64")
            .toString("utf8")
            .replace(/^\uFEFF/, ""),
        ).id;
      } catch (error) {
        console.warn("ts/apps/host/src/operation-script.ts: fallback after failure", error);
        /* Native preparation owns malformed manifest refusal. */
      }
      if (typeof id === "string") {
        try {
          requireIndexedPackageAvailable(id);
        } catch (error) {
          throw error instanceof PackageDiscoveryExceeded
            ? new CommandRejected({ kind: "domain", code: error.code, message: error.message }, 503)
            : error;
        }
        await requirePackageEnabled(id);
      }
    }
    const bounds = scriptPodMemberBounds;
    let sourceTotal = 0;
    let sourceCount = 0;
    const sourceDirectories = new Set<string>(["", "src"]);
    if (!Array.isArray(sourceBundle.files) || sourceBundle.files.length > bounds.maxFileCount)
      throw Error("Invalid Pod source bundle file count");
    const paths = new Set<string>();
    const directories = new Map<string, string>([["", ""]]);
    let total = 0;
    for (const file of sourceBundle.files) {
      if (!file || typeof file.path !== "string" || !isPackageMember(file.path))
        throw Error("Invalid captured Pod member");
      const folded = file.path.toLowerCase();
      if (paths.has(folded)) throw Error(`Duplicate Pod path: ${file.path}`);
      paths.add(folded);
      if (
        typeof file.bytesBase64 !== "string" ||
        file.bytesBase64.length > Math.ceil(bounds.maxFileBytes / 3) * 4
      )
        throw Error("Captured Pod file exceeds bounds");
      const bytes = Buffer.from(file.bytesBase64, "base64");
      if (bytes.toString("base64") !== file.bytesBase64)
        throw Error("Captured Pod file is not canonical base64");
      if (bytes.length > bounds.maxFileBytes || (total += bytes.length) > bounds.maxTotalBytes)
        throw Error("Captured Pod exceeds byte bounds");
      if (
        isCompilerSource(file.path) &&
        (++sourceCount > scriptPodSourceBounds.maxFileCount ||
          bytes.length > scriptPodSourceBounds.maxFileBytes ||
          (sourceTotal += bytes.length) > scriptPodSourceBounds.maxTotalBytes)
      )
        throw Error("Captured Pod source exceeds byte bounds or file count");
      const parts = file.path.split("/");
      for (let count = 1; count < parts.length; count++) {
        const directory = parts.slice(0, count).join("/");
        const previous = directories.get(directory.toLowerCase());
        if (previous && previous !== directory) throw Error("Case-colliding Pod directory");
        directories.set(directory.toLowerCase(), directory);
        if (isCompilerSource(file.path)) sourceDirectories.add(directory);
      }
    }
    if (
      sourceDirectories.size > scriptPodSourceBounds.maxDirectoryCount ||
      directories.size > bounds.maxDirectoryCount ||
      [...directories.keys()].some((path) => paths.has(path))
    )
      throw Error("Invalid captured Pod directories");
    return {
      sourceBundle: { files: sourceBundle.files.filter((file) => isCompilerInput(file.path)) },
    };
  }
  if (input.workspaceKey != null && typeof input.workspaceKey !== "string")
    throw Error("Invalid Pod workspace identity");
  const workspace = (input.workspaceKey as string | undefined) || "default";
  // Discovery that outlasts its wait says so at every script door, typed and 503 as Pages answer
  // it: the Pod was not looked for, so "no admitted Pod" would be a guess.
  const listing = await listPackages().catch((error: unknown) => {
    throw error instanceof PackageDiscoveryExceeded
      ? new CommandRejected({ kind: "domain", code: error.code, message: error.message }, 503)
      : error;
  });
  const pod = listing.packages.find((pod) => pod.folder === workspace);
  if (!pod) throw Error(`No admitted Pod in workspace '${workspace}'.`);
  return freezeScript({
    ...input,
    sourceBundle: (
      await capturePackage(pod).catch((error: unknown) => {
        throw error instanceof PackageDiscoveryExceeded
          ? new CommandRejected({ kind: "domain", code: error.code, message: error.message }, 503)
          : error;
      })
    ).sourceBundle,
  });
}
