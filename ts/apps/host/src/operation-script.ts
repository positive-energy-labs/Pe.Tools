import { parseContributionKey, type DocumentActTarget } from "@pe/host-contracts/agent";
import { scriptPodMemberBounds, type ScriptingExecute } from "@pe/host-contracts/generated";
import { Refused, sha256Hex, type StepRunner } from "@pe/host-core";
import { stepResult } from "@pe/host-internal/product-command";
import { Effect } from "effect";
import { z } from "zod";
import {
  capturePackage,
  isPackageMember,
  listPackages,
  PackageDiscoveryExceeded,
  productPodsRoots,
  projectPodIds,
  requireKnownPackageIdentity,
  requirePackageEnabled,
} from "./pod-index.ts";
import { podModelSchema, wrongPodModel } from "./pod-model.ts";
import { isCompilerInput } from "./script-revision.ts";

const scriptRefused = (message: string, problem = "script.refused", status = 409) =>
  new Refused({ problem, message, status });

const toDiscoveryRefusal = (error: unknown): never => {
  if (error instanceof PackageDiscoveryExceeded)
    throw new Refused({ problem: error.code, message: error.message, status: 503 });
  throw error;
};

/** Resolve one declared Do script and capture its admitted source bundle and directory once. */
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
  return { sourceBundle, podDirectory: pod.directory, mode: script.mode };
}

const sourceBundleSchema = z.object({
  files: z.array(z.object({ path: z.string(), bytesBase64: z.string() })),
});

/** One sentence for both doors that refuse a script with no exact document: this one and `/call`'s admission. */
export const scriptNeedsDocument =
  "A script run needs one exact open document target; choose a document before running it.";

const readJsonBase64 = (base64: string) =>
  JSON.parse(
    Buffer.from(base64, "base64")
      .toString("utf8")
      .replace(/^\uFEFF/, ""),
  );

/** Every Pod script door reaches this sealed bundle and exact target immediately before execution. */
export function runPodScript(
  step: StepRunner,
  /** The run's exact act: its key says where, its fence says which open lifetime. */
  target: { readonly act: DocumentActTarget; readonly sessionId: string },
  input: Record<string, unknown>,
  requestId?: string,
  probeRequestId?: string,
): Effect.Effect<unknown, Refused> {
  return Effect.gen(function* () {
    const captured =
      input.sourcePath != null && input.sourceBundle == null
        ? yield* Effect.tryPromise({
            try: () => freezeScript(input),
            catch: (error) =>
              error instanceof Refused
                ? error
                : scriptRefused(error instanceof Error ? error.message : String(error)),
          })
        : undefined;
    const sealedInput = captured
      ? {
          ...input,
          sourceBundle: captured.sourceBundle,
          ...(captured.podDirectory && input.podDirectory == null
            ? { podDirectory: captured.podDirectory }
            : {}),
        }
      : input;
    const model = yield* Effect.try({
      try: () => {
        const bundle = sourceBundleSchema.nullish().parse(sealedInput.sourceBundle);
        const manifest = bundle?.files.find((file) => file.path.toLowerCase() === "pod.json");
        if (!manifest) return undefined;
        const raw = readJsonBase64(manifest.bytesBase64);
        return raw.for === undefined ? undefined : podModelSchema.parse(raw.for);
      },
      catch: () =>
        new Refused({
          problem: "script.input",
          message: "Invalid Pod source bundle or model declaration",
          status: 400,
        }),
    });
    if (model) {
      const detail = yield* step
        .native({
          key: "revit.detail.elements",
          sessionId: target.sessionId,
          target: target.act,
          body: {
            query: {
              kind: "ElementReferences",
              elementIds: model.probes.map((probe) => probe.elementId),
            },
          },
          via: "scripting.execute",
          requestId: probeRequestId,
        })
        .pipe(Effect.flatMap(stepResult));
      const message = wrongPodModel(model, detail);
      if (message) return yield* scriptRefused(message, "wrong-model", 409);
    }
    return yield* step
      .native({
        key: "scripting.execute",
        sessionId: target.sessionId,
        target: target.act,
        body: sealedInput,
        requestId,
      })
      .pipe(Effect.flatMap(stepResult));
  });
}

export function requireScriptSuccess(value: unknown): void {
  const rec = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (rec?.status === "Succeeded") return;
  const diagnostics = Array.isArray(rec?.diagnostics) ? rec.diagnostics : [];
  const first = diagnostics.find(
    (entry): entry is { message: string } =>
      !!entry &&
      typeof entry === "object" &&
      (entry as { severity?: unknown }).severity === "Error" &&
      typeof (entry as { message?: unknown }).message === "string",
  );
  const cause = first?.message.split(/\r?\n/, 1)[0]?.trim().slice(0, 300);
  throw new Refused({
    problem: rec?.status === "Cancelled" ? "script.cancelled" : "script.failed",
    message: `Script execution ${typeof rec?.status === "string" ? rec.status : "returned no valid status"}${cause ? `: ${cause}` : ""}`,
    status: rec?.status === "Cancelled" ? 499 : 422,
  });
}

/**
 * The member facts one script run of `pod` consumes: manifest, project, selected entrypoint, and every `.cs`
 * beside it. Another entrypoint's `.csx` is not compiled and stales nothing here.
 */
export const scriptMemberFacts = (
  pod: string,
  files: readonly { path: string; bytesBase64: string }[],
  sourcePath: unknown,
) => {
  const entrypoint = String(sourcePath).replaceAll("\\", "/").trim().toLowerCase();
  return files
    .filter((file) => !/\.csx$/i.test(file.path) || file.path.toLowerCase() === entrypoint)
    .map((file) => ({
      kind: "member" as const,
      probe: { pod, path: file.path },
      expected: sha256Hex(Buffer.from(file.bytesBase64, "base64")),
    }));
};

type FrozenScript = {
  sourceBundle: ScriptingExecute.Req.ScriptPodSourceBundle;
  podDirectory?: string;
};

/** Capture is the only mutable-filesystem read for one admitted execution; native owns bundle decode and manifest rules. */
export async function freezeScript(
  input: Record<string, unknown>,
): Promise<FrozenScript | undefined> {
  if (input.sourcePath == null) return undefined;
  if (input.sourceBundle == null) {
    if (input.workspaceKey != null && typeof input.workspaceKey !== "string")
      throw Error("Invalid Pod workspace identity");
    const workspace = (input.workspaceKey as string | undefined) || "default";
    const listing = await listPackages().catch(toDiscoveryRefusal);
    const pod = listing.packages.find((p) => p.folder === workspace);
    if (!pod) throw Error(`No admitted Pod in workspace '${workspace}'.`);
    const { sourceBundle } = await capturePackage(pod).catch(toDiscoveryRefusal);
    await requirePackageEnabled(pod.id).catch(toDiscoveryRefusal);
    return { sourceBundle, podDirectory: pod.directory };
  }
  const bundle = sourceBundleSchema.parse(input.sourceBundle);
  const { maxFileCount, maxFileBytes, maxTotalBytes } = scriptPodMemberBounds;
  if (bundle.files.length > maxFileCount) throw Error("Invalid Pod source bundle file count");
  const maxBase64 = Math.ceil(maxFileBytes / 3) * 4;
  const seen = new Set<string>();
  const files: ScriptingExecute.Req.ScriptPodSourceFile[] = [];
  let total = 0;
  for (const file of bundle.files) {
    if (!isPackageMember(file.path)) throw Error("Invalid captured Pod member");
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) throw Error(`Duplicate Pod path: ${file.path}`);
    seen.add(folded);
    const bytes = Buffer.byteLength(file.bytesBase64, "base64");
    if (
      file.bytesBase64.length > maxBase64 ||
      bytes > maxFileBytes ||
      (total += bytes) > maxTotalBytes
    )
      throw Error("Captured Pod exceeds bounds");
    if (folded === "pod.json") {
      let id: unknown;
      try {
        id = readJsonBase64(file.bytesBase64).id;
      } catch {
        /* Native preparation owns malformed manifest refusal. */
      }
      if (typeof id === "string") await requirePackageEnabled(id).catch(toDiscoveryRefusal);
    }
    if (isCompilerInput(file.path)) files.push({ path: file.path, bytesBase64: file.bytesBase64 });
  }
  return {
    sourceBundle: { files },
    ...(typeof input.podDirectory === "string" ? { podDirectory: input.podDirectory } : {}),
  };
}
