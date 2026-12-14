import {
  cloudVersionSchema,
  documentActTargetSchema,
  instancesLaunchSchema,
  sameOpenFence,
  type ActionReceipt,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import { productPath, windowsPath } from "@pe/host-contracts/node/windows-path";
import { createHash } from "node:crypto";
import { z } from "zod";

import type { SessionDocument } from "@pe/host-contracts/pe-revit-contract";
import { sdkDocumentActSchema } from "./sdk-document-identity.ts";

export type InstancesLaunch = z.infer<typeof instancesLaunchSchema>;

/** A Revit cloud identity. Every other source is a local path or a `recent:` title. */
export const isCloudSource = (source: string) => /^(cld:\/\/|cloud:)/i.test(source);

/** Intent is frozen before allocation; the journal fold is the sole acquisition authority (ADR 0017 D6). */

// Parsed, not strict: an SDK incarnation also names its executable; only pid/start bind.
const processSchema = z.object({ pid: z.number().int(), processStartUtc: z.string() });
type AcquiredProcess = z.infer<typeof processSchema>;

const originSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("file-copy"),
    source: z.string(),
    detach: z.boolean(),
    baseline: z.string(),
    work: z.string(),
  }),
  z.strictObject({ kind: z.literal("new"), template: z.string() }),
  z.strictObject({
    kind: z.literal("version-copy"),
    source: z.string(),
    version: cloudVersionSchema,
    detach: z.literal(true),
    baseline: z.string(),
    work: z.string(),
  }),
]);

const acquisitionIntentSchema = z.strictObject({
  id: z.string().min(1),
  /** The exclusive root under pea-work; every path this acquisition may create lives in it. */
  root: z.string(),
  process: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("create"), year: z.string() }),
    /** A process another acquisition created; this one owns only its document. */
    z.strictObject({
      kind: z.literal("existing"),
      process: processSchema,
      acquisition: z.string(),
    }),
  ]),
  document: z
    .strictObject({ origin: originSchema, result: z.string(), diffPlan: z.string() })
    .nullable(),
});
export type AcquisitionIntent = z.infer<typeof acquisitionIntentSchema>;

const artifactSchema = z.strictObject({ path: z.string(), sha256: z.string(), bytes: z.number() });
const handedSchema = z.object({
  result: artifactSchema,
  diffPlan: z.string(),
  work: artifactSchema.nullable(),
});
const acquisitionSchema = z.strictObject({
  id: z.string(),
  intent: acquisitionIntentSchema,
  /** Reconciling includes unknown handover/cleanup steps; held is not a liveness claim. */
  state: z.enum(["planned", "reconciling", "held", "released"]),
  process: processSchema.nullable(),
  document: z.strictObject({ process: processSchema, act: documentActTargetSchema }).nullable(),
  /** Cleanup touches only the paths recorded by file steps. */
  files: z.array(z.string()).readonly(),
  baseline: artifactSchema.nullable(),
  handover: handedSchema.nullable(),
  artifacts: z.array(artifactSchema).readonly(),
});
export type Acquisition = Readonly<z.infer<typeof acquisitionSchema>>;

/** Action ids are caller text: never a path segment or an SDK name, only this digest of them. */
const acquisitionKey = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32);

/** A deterministic exclusive root. */
export const acquisitionRoot = (peaWork: string, id: string) =>
  productPath(peaWork).join(peaWork, acquisitionKey(id));

/** The SDK session a created process runs as: its own, never the checkout's default name. */
export const acquisitionSessionId = (id: string) => `pea-${acquisitionKey(id)}`;

const resultName = (source: string) => {
  const { basename, extname } = windowsPath;
  const ext = extname(source).toLowerCase();
  const stem = basename(source, extname(source)).replace(/[<>:"/\\|?*{}]/g, "_") || "document";
  return `${stem}${ext === ".rfa" || ext === ".rft" ? ".rfa" : ".rvt"}`;
};

/** Reserve every output before effects; an unknown worksharing hint must refuse upstream. */
export function planAcquisition(
  id: string,
  peaWork: string,
  process: AcquisitionIntent["process"],
  launch: InstancesLaunch | null,
  hint: boolean,
): AcquisitionIntent {
  const root = acquisitionRoot(peaWork, id);
  const { join } = productPath(root);
  if (!launch) return { id, root, process, document: null };
  if (launch.cloudVersion && (launch.template || launch.reload || !isCloudSource(launch.source)))
    throw Error(
      "An immutable APS version requires a cloud model source, never a template, reload or local file.",
    );
  if (launch.cloudVersion && launch.links === "allow")
    throw Error(
      "Immutable-version acquisition requires links refuse until a linked package is certified.",
    );
  if (launch.reload) throw Error("A reload acts on an open document; it is never an acquisition.");
  let origin: z.infer<typeof originSchema>;
  if (launch.template) origin = { kind: "new", template: launch.source };
  else if (isCloudSource(launch.source)) {
    if (!launch.cloudVersion)
      throw Error(
        "Cloud acquisition requires an explicit immutable APS version; connected model opens are refused.",
      );
    origin = {
      kind: "version-copy",
      source: launch.source,
      version: launch.cloudVersion,
      detach: true,
      baseline: join(root, "baseline", "model.rvt"),
      work: join(root, "work", "model.rvt"),
    };
  } else {
    if (!windowsPath.isAbsolute(launch.source))
      throw Error(
        `Pea opens a local path or a cloud identity; '${launch.source}' is neither. Read recents for the path it opens with.`,
      );
    const name = windowsPath.basename(launch.source);
    origin = {
      kind: "file-copy",
      source: launch.source,
      detach: hint || launch.detach === true,
      baseline: join(root, "baseline", name),
      work: join(root, "work", name),
    };
  }
  return {
    id,
    root,
    process,
    document: {
      origin,
      result: join(root, "result", resultName(launch.source)),
      diffPlan: join(root, "diff-plan.json"),
    },
  };
}

const preparedSchema = z.object({ acquisition: acquisitionIntentSchema.nullable() });
const acquisitionProvenanceSchema = z.object({
  acquisitionProvenance: z.object({
    intent: acquisitionIntentSchema,
    files: z.array(z.string()).optional(),
    baseline: artifactSchema.nullable().optional(),
  }),
});
const stepAcquisitionSchema = z.object({
  acquisition: acquisitionIntentSchema.optional(),
  acquisitionFiles: z.array(z.string()).optional(),
  acquisitionBaseline: artifactSchema.nullable().optional(),
});
const stepProcessSchema = z.object({ process: processSchema });
const saveArtifactStepSchema = z.object({ artifactOf: z.string() });
const saveResultProvenanceSchema = z.object({
  acquisitionProvenance: z.object({
    artifactOf: z.string(),
    artifact: artifactSchema.optional(),
  }),
});
const startedSchema = z.object({ session: z.object({ process: processSchema }) });
const openedDoc = z.object({ path: z.string().nullable() }).and(sdkDocumentActSchema);
// A live open records the CLI's DocOpResult; recovery records the op response, whose `result` is
// the bridge's document itself (`{requestId,key,verdict,result:{openId,path,…}}`, acceptance R4d).
const openedSchema = z.union([
  z.object({ document: openedDoc }).transform((r) => r.document),
  z.object({ result: openedDoc }).transform((r) => r.result),
]);
const copiedSchema = z.object({ sha256: z.string(), bytes: z.number() });
const fileStepInput = z.object({ to: z.string() });
const forAcquisition = z.object({ acquisition: z.string() });
const artifactStep = z.object({ acquisition: z.string(), to: z.string() });

const samePath = (a: string, b: string) =>
  windowsPath.normalize(a).toLowerCase() === windowsPath.normalize(b).toLowerCase();
const sameProcess = (a: AcquiredProcess, b: AcquiredProcess) =>
  a.pid === b.pid && a.processStartUtc === b.processStartUtc;
/** Steps decide, not the attempt's state: a recovered step is proven even before a resume. */
const uncertain = (row: ActionReceipt) =>
  row.steps.some((step) => step.state === "running" || step.state === "unknown");

/** Malformed persisted intent mints nothing; actions with no effects leave no acquisition. */
export function foldAcquisitions(receipts: readonly ActionReceipt[]): Acquisition[] {
  const linked = (key: string, id: string) =>
    receipts.filter(
      (row) => row.key === key && forAcquisition.safeParse(row.input).data?.acquisition === id,
    );
  return receipts.flatMap((row): Acquisition[] => {
    if (row.key !== "instances.start" && row.key !== "instances.open") return [];
    const resultProv =
      row.state === "succeeded"
        ? acquisitionProvenanceSchema.safeParse(row.result).data?.acquisitionProvenance
        : undefined;
    const stepProv = row.steps
      .map((step) => stepAcquisitionSchema.safeParse(step.input).data)
      .find((data) => data?.acquisition !== undefined);
    const intent =
      (row.prepared.state === "ready"
        ? preparedSchema.safeParse(row.prepared.value).data?.acquisition
        : undefined) ??
      resultProv?.intent ??
      stepProv?.acquisition;
    if (!intent || intent.id !== row.id) return [];
    const succeeded = (key: string) =>
      row.steps.find((step) => step.key === key && step.state === "succeeded");
    const startStep = succeeded(row.key === "instances.start" ? row.key : `${row.key}.start`);
    const created =
      intent.process.kind === "create" && startStep?.state === "succeeded"
        ? (startedSchema.safeParse(startStep.result).data?.session.process ?? null)
        : null;
    const openStep = row.key === "instances.open" ? succeeded("instances.open") : undefined;
    const opened =
      openStep?.state === "succeeded" ? openedSchema.safeParse(openStep.result).data : undefined;
    const origin = intent.document?.origin;
    const docProcess = intent.process.kind === "existing" ? intent.process.process : created;
    // A bound lifetime names the work copy it opened; another path is not this acquisition's.
    const document =
      opened &&
      docProcess &&
      (!origin ||
        !("work" in origin) ||
        (opened.path !== null && samePath(opened.path, origin.work)))
        ? { process: docProcess, act: { key: opened.key, fence: opened.fence } }
        : null;
    const legacyFiles = row.steps.flatMap((step) => {
      if (step.kind !== "file") return [];
      const parsed = fileStepInput.safeParse(step.input);
      return parsed.success ? [parsed.data.to] : [];
    });
    const files = resultProv?.files ?? stepProv?.acquisitionFiles ?? legacyFiles;
    const baselineStep = succeeded("acquisition.baseline");
    const copied =
      baselineStep?.state === "succeeded" ? copiedSchema.safeParse(baselineStep.result).data : null;
    const legacyBaseline =
      copied && origin && "baseline" in origin ? { path: origin.baseline, ...copied } : null;
    const baseline = resultProv?.baseline ?? stepProv?.acquisitionBaseline ?? legacyBaseline;
    const handovers = linked("instances.handover", row.id);
    const cleanups = linked("instances.cleanup", row.id);
    const handed = handovers.find((each) => each.state === "succeeded");
    const handover =
      handed?.state === "succeeded" ? (handedSchema.safeParse(handed.result).data ?? null) : null;
    // Only a dispatched Save As with an attested successor fence can move this authority.
    let act = document?.act;
    const saves = receipts.flatMap((entry) => {
      const handover = handovers.includes(entry);
      const saveAs =
        entry.key === "instances.save" &&
        ((entry.prepared.state === "ready" &&
          z.object({ artifactOf: z.literal(row.id) }).safeParse(entry.prepared.value).success) ||
          entry.steps.some(
            (step) =>
              step.key === "instances.save" &&
              saveArtifactStepSchema.safeParse(step.input).data?.artifactOf === row.id,
          ) ||
          (entry.state === "succeeded" &&
            saveResultProvenanceSchema.safeParse(entry.result).data?.acquisitionProvenance
              .artifactOf === row.id));
      return handover || saveAs
        ? entry.steps.filter(
            (step) => step.key === (handover ? "instances.handover.save" : "instances.save"),
          )
        : [];
    });
    saves.sort((a, b) => (a.dispatchedAt ?? "").localeCompare(b.dispatchedAt ?? ""));
    for (const step of saves) {
      const stepProc = step.process ?? stepProcessSchema.safeParse(step.input).data?.process;
      if (
        !act ||
        step.state !== "succeeded" ||
        !stepProc ||
        !docProcess ||
        !sameProcess(docProcess, stepProc)
      )
        continue;
      const input = z.object({ document: documentActTargetSchema }).safeParse(step.input).data;
      if (!input || !sameDocumentAct(act, input.document)) continue;
      const reply = openedSchema.safeParse(step.result).data;
      if (
        reply &&
        reply.fence.incarnationId === act.fence.incarnationId &&
        reply.fence.openId === act.fence.openId &&
        reply.fence.keyEpoch > act.fence.keyEpoch
      )
        act = { key: reply.key, fence: reply.fence };
    }
    const effects = row.steps.some((step) => step.state !== "failed" && step.state !== "cancelled");
    const state: Acquisition["state"] = cleanups.some((each) => each.state === "succeeded")
      ? "released"
      : uncertain(row) ||
          [...handovers, ...cleanups].some((each) => each.state === "running" || uncertain(each))
        ? "reconciling"
        : row.state === "running" && !effects
          ? "planned"
          : effects
            ? "held"
            : "released";
    if (state === "released" && !cleanups.length) return [];
    const artifacts = receipts.flatMap((each) => {
      if (each.key !== "instances.save") return [];
      const legacy = each.steps.flatMap((step) =>
        step.key === "acquisition.artifact" &&
        step.state === "succeeded" &&
        artifactStep.safeParse(step.input).data?.acquisition === row.id
          ? (artifactSchema.safeParse(step.result).data ?? [])
          : [],
      );
      if (legacy.length) return legacy;
      const prov =
        each.state === "succeeded"
          ? saveResultProvenanceSchema.safeParse(each.result).data?.acquisitionProvenance
          : undefined;
      return prov?.artifactOf === row.id && prov.artifact ? [prov.artifact] : [];
    });
    return [
      {
        id: row.id,
        intent,
        state,
        process: created,
        document: document && act ? { ...document, act } : null,
        files,
        baseline,
        handover,
        artifacts,
      },
    ];
  });
}

/** The held acquisition that created this exact Revit; reconciling and released ones never do. */
export const heldProcess = (acquisitions: readonly Acquisition[], process: AcquiredProcess) =>
  acquisitions.find(
    (each) => each.state === "held" && each.process && sameProcess(each.process, process),
  ) ?? null;

/** The provenance label: Pea started this Revit and no cleanup released it. Never authority. */
export const processWhose = (acquisitions: readonly Acquisition[], process: AcquiredProcess) =>
  acquisitions.some(
    (each) => each.state !== "released" && each.process && sameProcess(each.process, process),
  )
    ? ("pea" as const)
    : ("you" as const);

type NativeFacts = Pick<SessionDocument, "isWorkshared" | "isDetached"> &
  Partial<Pick<SessionDocument, "isCloud">>;

/**
 * Why one SDK document is not natively certified independent, or null when it is: not workshared,
 * or detached. An unread fact is never independence. Central and cloud acquisition are owed.
 */
export function unindependent(doc: NativeFacts): string | null {
  if (doc.isWorkshared === false || doc.isDetached === true) return null;
  // Absent is a payload that never read the fact (beta.202's wire); null a native read that failed.
  if (typeof doc.isWorkshared !== "boolean") return "the SDK has no native isWorkshared for it";
  if (typeof doc.isDetached !== "boolean")
    return "it is workshared and the SDK has no native isDetached for it";
  return "it is workshared and not detached; central and cloud acquisition are not supported";
}

export const sameDocumentAct = (
  act: DocumentActTarget,
  row: { key?: string | null; fence?: DocumentActTarget["fence"] | null },
) => row.key === act.key && !!row.fence && sameOpenFence(act.fence, row.fence);

/** Writes require a held lifetime, native independence, and exactly one executor-attested product join. */
export function acquiredDocuments(
  acquisitions: readonly Acquisition[],
  process: AcquiredProcess,
  sdkDocuments: readonly ({ openId: string | null } & NativeFacts)[] | null,
  productDocuments: readonly {
    key?: string | null;
    fence?: DocumentActTarget["fence"] | null;
  }[],
): Map<string, string> {
  const owned = new Map<string, string>();
  for (const each of acquisitions) {
    const document = each.document;
    if (each.state !== "held" || !document || !sameProcess(document.process, process)) continue;
    const sdk = sdkDocuments?.filter((doc) => doc.openId === document.act.fence.openId) ?? [];
    const independent =
      sdk.length === 1 &&
      unindependent(sdk[0]!) === null &&
      (each.intent.document?.origin.kind !== "version-copy" || sdk[0]!.isCloud === false);
    const product = productDocuments.filter((row) => row.key === document.act.key);
    if (independent && product.length === 1 && sameDocumentAct(document.act, product[0]!))
      owned.set(document.act.key, each.id);
  }
  return owned;
}
