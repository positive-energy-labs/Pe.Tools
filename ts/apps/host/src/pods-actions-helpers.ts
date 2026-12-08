import { createHash } from "node:crypto";
import { Effect } from "effect";
import { z } from "zod";
import {
  SCHEDULE_BATCH_SCHEMA,
  diagnosticSchema,
  ffPlanEntrySchema,
  nativeProcessSchema,
  podMemberSchema,
  revitDataIssueSchema,
  type Consumed as Dependency,
  type DocumentActTarget,
  type PodMember,
} from "@pe/agent-contracts";
import type { PodMemberWritten } from "@pe/host-contracts/operation-types";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { refused } from "@pe/host-internal/command-executor";
import { targetHomes } from "@pe/host-internal/target-homes";
import { readBridge } from "./bridge.ts";
import { runPods, type PodDependencies } from "./family-actions.ts";
import { composedSpec, readMember, writeRun, type PodContext } from "./settings.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const stamp = (at: string) => at.replace(/[:.]/g, "-");
export const sanitizeName = (name: string) =>
  name
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "")
    .trim()
    .replace(/\s+/g, "-") || "captured";

export const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return String(error);
};

export const podContext = (
  deps: PodDependencies,
  bridge: RevitBridge["Service"],
  target?: DocumentActTarget["key"],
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
      `${stamp(at)}-${digest(written.path).slice(0, 8)}`,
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

const composedSourceSchema = z.object({
  root: z.object({
    id: z.string().nullable().optional(),
    path: z.string(),
    sha256: z.string(),
    bytesBase64: z.string(),
    origin: z.enum(["SavedMember", "SuppliedDraft", "Operation"]),
  }),
  dependencies: z.array(
    z.object({ id: z.string(), path: z.string(), sha256: z.string(), bytesBase64: z.string() }),
  ),
});

const scheduleApplyNativeSchema = z.object({ specJson: z.string(), source: composedSourceSchema });

export const scheduleApplyResSchema = z.object({
  scheduleId: z.number().int(),
  scheduleName: z.string(),
  appliedFieldCount: z.number().int(),
  skipped: z.array(z.string()),
  warnings: z.array(z.string()),
  receiptPath: z.string().nullish(),
});
export const scheduleCaptureResSchema = z.object({
  scheduleName: z.string(),
  specJson: z.string(),
});
export const familyPlanResSchema = z.object({
  families: z.array(ffPlanEntrySchema),
  diagnostics: z.array(diagnosticSchema),
});
export const familyCaptureResSchema = z.object({
  familyName: z.string(),
  modelJson: z.string(),
  unmodeledCount: z.number().int(),
  coverage: z.record(z.string(), z.string()),
  issues: z.array(revitDataIssueSchema),
});
export const capturedModelSchema = z.looseObject({ unmodeled: z.array(z.unknown()).optional() });

export const preparedScheduleApplySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("schedule-single"),
    process: nativeProcessSchema,
    member: podMemberSchema,
    input: scheduleApplyNativeSchema,
  }),
  z.strictObject({
    kind: z.literal("schedule-batch"),
    process: nativeProcessSchema,
    member: podMemberSchema,
    items: z.array(z.strictObject({ member: podMemberSchema, input: scheduleApplyNativeSchema })),
  }),
]);
export const preparedScheduleCaptureSchema = z.strictObject({
  kind: z.literal("schedule-capture"),
  process: nativeProcessSchema,
  pod: z.string(),
  scheduleId: z.number().int(),
  path: z.string().nullable(),
  at: z.string(),
});
export const preparedFamilyApplySchema = z.strictObject({
  kind: z.literal("family-apply"),
  process: nativeProcessSchema,
  member: podMemberSchema,
  input: z.object({
    specJson: z.string(),
    expectedPlanHashes: z.record(z.string(), z.string()),
    source: composedSourceSchema,
    executionOptions: z.record(z.string(), z.unknown()).nullish(),
    plan: z.string(),
  }),
});
export const preparedFamilyCaptureSchema = z.strictObject({
  kind: z.literal("family-capture"),
  process: nativeProcessSchema,
  pod: z.string(),
  path: z.string().nullable(),
  at: z.string(),
});

export const composeMemberForApply = async (
  deps: PodDependencies,
  member: PodMember,
  pods: PodContext,
) => {
  const read = await runPods(deps, readMember(member, pods)).catch((error) => {
    throw refused(`Could not read ${member.pod}:${member.path}: ${errorText(error)}`);
  });
  const composed = await runPods(
    deps,
    composedSpec({ pod: member.pod, path: member.path, sha256: read.sha256 }, pods),
  ).catch((error) => {
    throw refused(`Could not compose ${member.pod}:${member.path}: ${errorText(error)}`);
  });
  const source = {
    root: { ...composed.source },
    dependencies: composed.dependencies.map((item) => ({ ...item })),
  };
  const consumes: Dependency[] = [];
  for (const item of [source.root, ...source.dependencies]) {
    if ((!("origin" in item) || item.origin === "SavedMember") && item.id) {
      consumes.push({
        kind: "member",
        probe: { pod: item.id, path: item.path },
        expected: item.sha256,
      });
    }
  }
  return { specJson: composed.spec, source, consumes };
};

const batchJsonSchema = z.looseObject({
  $schema: z.string().optional(),
  ScheduleFiles: z.array(z.unknown()).optional(),
});

export const parseBatchSchedulePaths = (
  member: PodMember,
  rawContent: string,
): readonly string[] | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(rawContent.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw refused(`${member.pod}:${member.path} is not valid JSON: ${errorText(error)}`);
  }
  const parsed = batchJsonSchema.safeParse(raw);
  if (!parsed.success) return null;
  const isBatch =
    Boolean(parsed.data.$schema?.endsWith(SCHEDULE_BATCH_SCHEMA)) ||
    Array.isArray(parsed.data.ScheduleFiles);
  if (!isBatch) return null;
  if (!parsed.data.ScheduleFiles?.length) {
    throw refused(`Batch ${member.pod}:${member.path} has no ScheduleFiles entries.`);
  }
  return parsed.data.ScheduleFiles.map((entry, idx) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw refused(
        `Batch ${member.pod}:${member.path} has an invalid ScheduleFiles[${idx}] entry.`,
      );
    }
    const normalized = entry.replace(/\\/g, "/").replace(/^\/+/, "");
    return normalized.startsWith("settings/") ? normalized : `settings/${normalized}`;
  });
};
