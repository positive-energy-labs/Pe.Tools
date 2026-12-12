import { Effect } from "effect";
import { z } from "zod";
import {
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_MEMBER_DIR,
  nativeProcessSchema,
  podMemberSchema,
  type Consumed as Dependency,
  type PodMember,
  type ScheduleMemberReceipt,
} from "@pe/host-contracts/agent";
import type { ScheduleApply, ScheduleCapture } from "@pe/host-contracts/generated";
import { commands } from "@pe/product-catalog/actions";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { command, refused } from "@pe/host-internal/command-executor";
import { runPods, sourceRunDirectory, type FamilyActionDependencies } from "./family-actions.ts";
import {
  createPodNativeRuntime,
  familySpecEffect,
  type PodDependencies,
} from "./pod-command-helpers.ts";
import { readMember, type PodContext } from "./settings.ts";

const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return String(error);
};

const sanitizeName = (name: string) =>
  name
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "")
    .trim()
    .replace(/\s+/g, "-") || "captured";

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
const scheduleApplyResSchema = z.object({
  scheduleId: z.number().int(),
  scheduleName: z.string(),
  appliedFieldCount: z.number().int(),
  skipped: z.array(z.string()),
  warnings: z.array(z.string()),
  receiptPath: z.string().nullish(),
});
const absent = z.nullish(z.never());
const scheduleApplyOutcomeSchema = z.union([
  z.object({ applied: scheduleApplyResSchema, error: absent, uncertain: absent, notRun: absent }),
  z.object({ applied: absent, error: z.string(), uncertain: absent, notRun: absent }),
  z.object({ applied: absent, error: z.string(), uncertain: z.literal(true), notRun: absent }),
  z.object({ applied: absent, error: z.string(), uncertain: absent, notRun: z.literal(true) }),
]);
const scheduleCaptureResSchema = z.object({ scheduleName: z.string(), specJson: z.string() });
const batchJsonSchema = z.looseObject({
  $schema: z.string().optional(),
  ScheduleFiles: z.array(z.unknown()).optional(),
});

const preparedScheduleApplySchema = z.discriminatedUnion("kind", [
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
    input: z.strictObject({ items: z.array(scheduleApplyNativeSchema).min(1) }),
  }),
]);
const preparedScheduleCaptureSchema = z.strictObject({
  kind: z.literal("schedule-capture"),
  process: nativeProcessSchema,
  pod: z.string(),
  scheduleId: z.number().int(),
  path: z.string().nullable(),
  at: z.string(),
});

const composeScheduleMember = async (
  deps: PodDependencies,
  member: PodMember,
  pods: PodContext,
) => {
  const read = await runPods(deps, readMember(member, pods)).catch((error) => {
    throw refused(`Could not read ${member.pod}:${member.path}: ${errorText(error)}`);
  });
  const value = await runPods(
    deps,
    familySpecEffect({ ...member, sha256: read.sha256 }, pods),
  ).catch((error) => {
    throw refused(`Could not compose ${member.pod}:${member.path}: ${errorText(error)}`);
  });
  const consumes: Dependency[] = [];
  for (const item of [value.source.root, ...value.source.dependencies]) {
    if ((!("origin" in item) || item.origin === "SavedMember") && item.id) {
      consumes.push({
        kind: "member",
        probe: { pod: item.id, path: item.path },
        expected: item.sha256,
      });
    }
  }
  return { ...value, consumes };
};

const parseBatchSchedulePaths = (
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

export function podsExecutors(bridge: RevitBridge["Service"], deps: FamilyActionDependencies = {}) {
  const { podsFor, lifetimeOf, nativeBinding, invokeNative, captureBind, fileCapturedMember } =
    createPodNativeRuntime(bridge, (effect, options) => runPods(deps, effect, options), deps);

  const scheduleApply = command(commands["schedule.apply"], preparedScheduleApplySchema, {
    seal: (p) => ({ request: p.input }),
    // The Work boundary admits this input: derived from Work, parsed by the authored schema, plus
    // its Work handle. Never re-parse it with the authored (strict) schema here.
    bind: async (ctx) => {
      const { member } = ctx.admission.input;
      if (!member) throw refused("Choose a Pod schedule member first.");
      const [bound, pods] = await Promise.all([nativeBinding(ctx, "project"), podsFor(ctx)]);
      const rootRead = await runPods(deps, readMember(member, pods)).catch((error) => {
        throw refused(`Could not read ${member.pod}:${member.path}: ${errorText(error)}`);
      });
      const batchPaths = parseBatchSchedulePaths(member, rootRead.content);
      const runDir = await sourceRunDirectory(member.pod, deps, pods);
      if (batchPaths) {
        const consumes: Dependency[] = [
          ...bound.consumes,
          {
            kind: "member",
            probe: { pod: member.pod, path: member.path },
            expected: rootRead.sha256,
          },
        ];
        const items: ScheduleApply.Req.ScheduleSpecApplyItem[] = [];
        for (const path of batchPaths) {
          const itemMember: PodMember = { pod: member.pod, path };
          const composed = await composeScheduleMember(deps, itemMember, pods).catch((error) => {
            throw refused(
              `Batch member '${path}' in pod '${member.pod}' failed: ${errorText(error)}`,
            );
          });
          consumes.push(...composed.consumes);
          items.push({ specJson: composed.specJson, source: composed.source });
        }
        return {
          consumes,
          effects: [{ kind: "directory" as const, path: runDir.path }],
          prepare: async () => ({
            kind: "schedule-batch" as const,
            process: bound.process,
            member,
            input: { items } satisfies ScheduleApply.Req.Request,
          }),
        };
      }
      const composed = await composeScheduleMember(deps, member, pods);
      return {
        consumes: [...bound.consumes, ...composed.consumes],
        effects: [{ kind: "directory" as const, path: runDir.path }],
        prepare: async () => ({
          kind: "schedule-single" as const,
          process: bound.process,
          member,
          input: {
            specJson: composed.specJson,
            source: composed.source,
          } satisfies ScheduleApply.Req.Request,
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const prepared = execution.prepared;
        const { pod, path } = prepared.member;
        const raw = yield* invokeNative(ctx, execution, "schedule.apply", prepared);
        let members: ScheduleMemberReceipt[];
        if (prepared.kind === "schedule-batch") {
          const { items } = prepared.input;
          const outcomes = z
            .object({ items: z.array(scheduleApplyOutcomeSchema).length(items.length) })
            .parse(raw);
          members = outcomes.items.map(({ applied, error, uncertain, notRun }, index) => {
            const path = items[index].source.root.path;
            return applied
              ? { pod, path, success: true, ...applied }
              : {
                  pod,
                  path,
                  success: false,
                  error,
                  ...(uncertain ? { uncertain } : {}),
                  ...(notRun ? { notRun } : {}),
                };
          });
        } else {
          members = [{ pod, path, success: true, ...scheduleApplyResSchema.parse(raw) }];
        }
        const succeeded = members.filter((m) => m.success).length;
        const uncertain = members.filter((m) => m.uncertain).length;
        const notRun = members.filter((m) => m.notRun).length;
        return {
          executionContext: lifetimeOf(ctx),
          batch: prepared.kind === "schedule-batch",
          member: prepared.member,
          succeeded,
          failed: members.length - succeeded - uncertain - notRun,
          uncertain,
          notRun,
          members,
        };
      }),
  });

  const scheduleCapture = command(commands["schedule.capture"], preparedScheduleCaptureSchema, {
    bind: async (ctx) => {
      const input = ctx.admission.input;
      const bound = await captureBind(ctx, "project", input.pod, input.path);
      return {
        consumes: bound.consumes,
        effects: bound.effects,
        prepare: async () => ({
          kind: "schedule-capture" as const,
          process: bound.process,
          pod: input.pod,
          scheduleId: input.scheduleId,
          path: input.path ?? null,
          at: new Date().toISOString(),
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const prepared = execution.prepared;
        const captured = scheduleCaptureResSchema.parse(
          yield* invokeNative(ctx, execution, "schedule.capture", {
            input: { scheduleId: prepared.scheduleId } satisfies ScheduleCapture.Req.Request,
            process: prepared.process,
          }),
        );
        const path =
          prepared.path ??
          `${SCHEDULE_MEMBER_DIR}${sanitizeName(captured.scheduleName)}-${prepared.at.replace(/[:.]/g, "-")}.json`;
        const filed = yield* fileCapturedMember(
          ctx,
          execution,
          prepared.pod,
          path,
          captured.specJson,
          prepared.at,
          "schedule.capture",
        );
        return {
          executionContext: lifetimeOf(ctx),
          ...filed,
          scheduleName: captured.scheduleName,
        };
      }),
  });

  return {
    "schedule.apply": scheduleApply,
    "schedule.capture": scheduleCapture,
  };
}
