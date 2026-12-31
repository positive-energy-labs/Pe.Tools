import {
  bindWork,
  SCHEDULE_BATCH_SCHEMA,
  scheduleMemberReceiptSchema,
  withoutSuggestions,
  workKey,
  type Consumed as Dependency,
  type PodMember,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";

import type { ScheduleApply, ScheduleCapture } from "@pe/host-contracts/generated";
import { defineCommand, type Command as CoreCommand, type RevitFleet } from "@pe/host-core";
import {
  consumedWork,
  openProductDocument,
  productDecode,
  productRefusal,
  productTry,
  productWorkWrite,
  readProductWork,
  stepResult,
  type ProductDocumentMark,
} from "@pe/host-internal/product-command";
import { commands, tools } from "@pe/product-catalog/actions";
import { fleetLifetimeEffect } from "./fleet-helpers.ts";
import {
  podContextFor,
  runPodFs,
  sealPodSpec,
  sourceRunDirectory,
  writeCaptureRun,
  writeMemberOnce,
  type PodDependencies,
} from "./pod-command-helpers.ts";
import { readMember, type PodContext } from "./settings.ts";

const SCHEDULE_MEMBER_DIR = "settings/schedules/";

type ScheduleMemberReceipt = z.infer<typeof scheduleMemberReceiptSchema>;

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

const composeScheduleMember = Effect.fn("Schedule.composeMember")(function* (
  member: PodMember,
  pods: PodContext,
) {
  const read = yield* runPodFs(readMember(member, pods)).pipe(
    Effect.mapError((error) =>
      productRefusal(`Could not read ${member.pod}:${member.path}: ${errorText(error)}`),
    ),
  );
  const value = yield* runPodFs(sealPodSpec({ ...member, sha256: read.sha256 }, pods)).pipe(
    Effect.mapError((error) =>
      productRefusal(`Could not compose ${member.pod}:${member.path}: ${errorText(error)}`),
    ),
  );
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
});

const parseBatchSchedulePaths = (
  member: PodMember,
  rawContent: string,
): readonly string[] | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(rawContent.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw productRefusal(`${member.pod}:${member.path} is not valid JSON: ${errorText(error)}`);
  }
  const parsed = batchJsonSchema.safeParse(raw);
  if (!parsed.success) return null;
  const isBatch =
    Boolean(parsed.data.$schema?.endsWith(SCHEDULE_BATCH_SCHEMA)) ||
    Array.isArray(parsed.data.ScheduleFiles);
  if (!isBatch) return null;
  if (!parsed.data.ScheduleFiles?.length)
    throw productRefusal(`Batch ${member.pod}:${member.path} has no ScheduleFiles entries.`);
  return parsed.data.ScheduleFiles.map((entry, idx) => {
    if (typeof entry !== "string" || !entry.trim())
      throw productRefusal(
        `Batch ${member.pod}:${member.path} has an invalid ScheduleFiles[${idx}] entry.`,
      );
    const normalized = entry.replace(/\\/g, "/").replace(/^\/+/, "");
    return normalized.startsWith("settings/") ? normalized : `settings/${normalized}`;
  });
};

export function podsExecutors(
  fleet: RevitFleet["Service"],
  deps: PodDependencies = {},
  mark?: ProductDocumentMark,
): Record<string, CoreCommand<any, any>> {
  const scheduleApplyOf = (key: "schedule.apply" | "schedule.apply.preview") =>
    productWorkWrite(
      { key, ...commands[key] },
      tools.pods.work,
      mark,
      Effect.fn("Schedule.bindApply")(function* (ctx) {
        const { member } = yield* productDecode(
          commands["schedule.apply"].authoredInput,
          ctx.authored,
        );
        if (!member) return yield* productRefusal("Choose a Pod schedule member first.");
        const { process } = yield* fleetLifetimeEffect(fleet, ctx.target, "project");
        const pods = yield* podContextFor(deps, fleet, ctx.target);
        const rootRead = yield* runPodFs(readMember(member, pods)).pipe(
          Effect.mapError((error) =>
            productRefusal(`Could not read ${member.pod}:${member.path}: ${errorText(error)}`),
          ),
        );
        const batchPaths = yield* productTry("schedule.batch", () =>
          parseBatchSchedulePaths(member, rootRead.content),
        );
        const runDir = yield* runPodFs(sourceRunDirectory(member.pod, pods));
        const incarnation: Dependency = {
          kind: "incarnation",
          probe: { target: ctx.target, process },
          expected: true,
        };
        if (batchPaths) {
          const consumes: Dependency[] = [
            incarnation,
            {
              kind: "member",
              probe: { pod: member.pod, path: member.path },
              expected: rootRead.sha256,
            },
          ];
          const items: ScheduleApply.Req.ScheduleSpecApplyItem[] = [];
          for (const path of batchPaths) {
            const composed = yield* composeScheduleMember({ pod: member.pod, path }, pods).pipe(
              Effect.mapError((error) =>
                productRefusal(
                  `Batch member '${path}' in pod '${member.pod}' failed: ${errorText(error)}`,
                ),
              ),
            );
            consumes.push(...composed.consumes);
            items.push({ specJson: composed.specJson, source: composed.source });
          }
          return {
            kind: "schedule-batch" as const,
            member,
            request: { items } satisfies ScheduleApply.Req.Request,
            consumes,
            footprint: [
              { kind: "document" as const, key: ctx.act.key },
              { kind: "directory" as const, path: runDir.path },
            ],
          };
        }
        const composed = yield* composeScheduleMember(member, pods);
        return {
          kind: "schedule-single" as const,
          member,
          request: {
            specJson: composed.specJson,
            source: composed.source,
          } satisfies ScheduleApply.Req.Request,
          consumes: [incarnation, ...composed.consumes],
          footprint: [
            { kind: "document" as const, key: ctx.act.key },
            { kind: "directory" as const, path: runDir.path },
          ],
        };
      }),
      key === "schedule.apply.preview"
        ? undefined
        : (p, opening, step) =>
            Effect.gen(function* () {
              const { pod, path } = p.member;
              const raw = yield* step
                .native({
                  key: "schedule.apply",
                  sessionId: opening.sessionId,
                  target: opening.act,
                  body: p.request,
                })
                .pipe(Effect.flatMap(stepResult));
              let members: ScheduleMemberReceipt[];
              if (p.kind === "schedule-batch") {
                const { items } = p.request;
                const outcomes = yield* productDecode(
                  z.object({ items: z.array(scheduleApplyOutcomeSchema).length(items.length) }),
                  raw,
                  "schedule.apply.response",
                );
                members = outcomes.items.map(({ applied, error, uncertain, notRun }, index) => {
                  const itemPath = items[index]!.source.root.path;
                  return applied
                    ? { pod, path: itemPath, success: true, ...applied }
                    : {
                        pod,
                        path: itemPath,
                        success: false,
                        error,
                        ...(uncertain ? { uncertain } : {}),
                        ...(notRun ? { notRun } : {}),
                      };
                });
              } else {
                const applied = yield* productDecode(
                  scheduleApplyResSchema,
                  raw,
                  "schedule.apply.response",
                );
                members = [{ pod, path, success: true, ...applied }];
              }
              const succeeded = members.filter((m) => m.success).length;
              const uncertain = members.filter((m) => m.uncertain).length;
              const notRun = members.filter((m) => m.notRun).length;
              return {
                executionContext: opening.act,
                batch: p.kind === "schedule-batch",
                member: p.member,
                succeeded,
                failed: members.length - succeeded - uncertain - notRun,
                uncertain,
                notRun,
                members,
              };
            }),
    );

  const scheduleCapture = defineCommand(
    { key: "schedule.capture", input: commands["schedule.capture"].input },
    {
      bind: (admission, ctx) =>
        Effect.gen(function* () {
          const opening = yield* openProductDocument(ctx.target);
          const handle = admission.work;
          if (workKey(handle.key) !== workKey(bindWork(tools.pods.work.route, opening.act.key)))
            return yield* productRefusal(
              `Expected ${tools.pods.work.route} Work for the selected document.`,
              "work.target",
            );
          const doc = yield* readProductWork(tools.pods.work.schema, handle);
          const derived = yield* productTry("domain.refused", () =>
            commands["schedule.capture"].derive(withoutSuggestions(doc)),
          );
          const input = yield* productDecode(commands["schedule.capture"].authoredInput, derived);
          const { process } = yield* fleetLifetimeEffect(fleet, opening.target, "project");
          const pods = yield* podContextFor(deps, fleet, opening.target);
          const runDir = yield* runPodFs(sourceRunDirectory(input.pod, pods));
          return {
            prepared: {
              opening,
              pods,
              by: ctx.by,
              pod: input.pod,
              scheduleId: input.scheduleId,
              path: input.path ?? null,
              at: new Date().toISOString(),
            },
            target: opening.target,
            claims: [],
            consumes: [
              consumedWork(handle, doc, [], tools.pods.work.editable),
              {
                kind: "incarnation" as const,
                probe: { target: opening.target, process },
                expected: true,
              },
            ],
            footprint: [
              ...(input.path
                ? [{ kind: "member" as const, pod: input.pod, path: input.path }]
                : []),
              { kind: "directory" as const, path: runDir.path },
            ],
          };
        }),
      run: (p, step) =>
        Effect.gen(function* () {
          const raw = yield* step
            .native({
              key: "schedule.capture",
              sessionId: p.opening.sessionId,
              target: p.opening.act,
              body: { scheduleId: p.scheduleId } satisfies ScheduleCapture.Req.Request,
            })
            .pipe(Effect.flatMap(stepResult));
          const captured = yield* productDecode(
            scheduleCaptureResSchema,
            raw,
            "schedule.capture.response",
          );
          const path =
            p.path ??
            `${SCHEDULE_MEMBER_DIR}${sanitizeName(captured.scheduleName)}-${p.at.replace(/[:.]/g, "-")}.json`;
          const written = yield* writeMemberOnce(
            { pod: p.pod, path, content: captured.specJson },
            p.pods,
            p.by,
          );
          const runDir = yield* runPodFs(
            writeCaptureRun(p.pods, p.at, written, "schedule.capture"),
          );
          return {
            result: {
              executionContext: p.opening.act,
              member: { pod: written.pod, path: written.path, sha256: written.sha256 },
              run: runDir,
              scheduleName: captured.scheduleName,
            },
          };
        }),
    },
  );

  return {
    "schedule.apply": scheduleApplyOf("schedule.apply"),
    "schedule.apply.preview": scheduleApplyOf("schedule.apply.preview"),
    "schedule.capture": scheduleCapture,
  };
}
