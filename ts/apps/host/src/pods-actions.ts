import { Effect } from "effect";
import { z } from "zod";
import {
  FAMILY_MODEL_SCHEMA,
  SCHEDULE_MEMBER_DIR,
  familyApplyInputSchema,
  familyCaptureInputSchema,
  familyMemberPath,
  familyNativeApplyResultSchema,
  nativeProcessSchema,
  scheduleApplyInputSchema,
  scheduleCaptureInputSchema,
  type Consumed as Dependency,
  type DocumentActTarget,
  type PodMember,
  type ScheduleMemberReceipt,
} from "@pe/agent-contracts";
import type {
  FamilyApply,
  FamilyCapture,
  FamilyPlan,
  ScheduleApply,
  ScheduleCapture,
} from "@pe/host-contracts/generated";
import { commands } from "@pe/mcps/product-actions";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import type { RevitBridge } from "@pe/host-internal/bridge";
import {
  actFor,
  command,
  io,
  nativeStep,
  refused,
  type CommandContext,
} from "@pe/host-internal/command-executor";
import { readBridge } from "./bridge.ts";
import { lifetime } from "./document-lifetime.ts";
import { runPods, sourceRunDirectory, type FamilyActionDependencies } from "./family-actions.ts";
import { readMember, writeMember } from "./settings.ts";
import {
  capturedModelSchema,
  composeMemberForApply,
  errorText,
  familyCaptureResSchema,
  familyPlanResSchema,
  parseBatchSchedulePaths,
  podContext,
  preparedFamilyApplySchema,
  preparedFamilyCaptureSchema,
  preparedScheduleApplySchema,
  preparedScheduleCaptureSchema,
  sanitizeName,
  scheduleApplyResSchema,
  scheduleCaptureResSchema,
  stamp,
  writeCaptureRun,
} from "./pods-actions-helpers.ts";

export function podsExecutors(bridge: RevitBridge["Service"], deps: FamilyActionDependencies = {}) {
  const podsFor = (ctx: CommandContext) =>
    runPods(
      deps,
      podContext(
        deps,
        bridge,
        ctx.admission.target.kind === "document" ? ctx.admission.target.key : undefined,
      ),
    );
  const lifetimeOf = (ctx: CommandContext): DocumentActTarget => {
    const target = ctx.admission.target;
    if (target.kind !== "document" || !("fence" in target))
      throw refused("Select an exact document lifetime", "missing");
    return { key: target.key, fence: target.fence };
  };
  const nativeBinding = async (ctx: CommandContext, requiredKind: true | "project") => {
    const act = lifetimeOf(ctx);
    const selected = ctx.admission.target;
    const { session, process } = await lifetime(
      bridge,
      selected.kind === "document" ? { ...act, session: selected.session } : act,
      requiredKind,
      deps,
    );
    return {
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
    input: unknown,
    process: z.infer<typeof nativeProcessSchema>,
  ) =>
    execution.step(
      "native",
      key,
      input,
      (id) =>
        nativeStep(bridge, { key: lifetimeOf(ctx).key, act: actFor(ctx, key) }, key, input, id),
      { process },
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
        io(() => runPods(deps, writeMember(request, pods))),
      );
      const run = yield* io(() => writeCaptureRun(deps, pods, at, written, operation, outputs));
      return { member: { pod: written.pod, path: written.path, sha256: written.sha256 }, run };
    });

  const scheduleApply = command(commands["schedule.apply"], preparedScheduleApplySchema, {
    seal: (p) => ({
      request: p.kind === "schedule-batch" ? p.items.map((i) => i.input) : p.input,
    }),
    bind: async (ctx) => {
      const parsed = scheduleApplyInputSchema.parse(ctx.admission.input);
      if (!parsed.member) throw refused("Choose a Pod schedule member first.");
      const member = parsed.member;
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
        const items: { member: PodMember; input: ScheduleApply.Req.Request }[] = [];
        for (const path of batchPaths) {
          const itemMember: PodMember = { pod: member.pod, path };
          const composed = await composeMemberForApply(deps, itemMember, pods).catch((error) => {
            throw refused(
              `Batch member '${path}' in pod '${member.pod}' failed: ${errorText(error)}`,
            );
          });
          consumes.push(...composed.consumes);
          items.push({
            member: itemMember,
            input: { specJson: composed.specJson, source: composed.source },
          });
        }
        return {
          consumes,
          effects: [{ kind: "directory" as const, path: runDir.path }],
          prepare: async () => ({
            kind: "schedule-batch" as const,
            process: bound.process,
            member,
            items,
          }),
        };
      }
      const composed = await composeMemberForApply(deps, member, pods);
      return {
        consumes: [...bound.consumes, ...composed.consumes],
        effects: [{ kind: "directory" as const, path: runDir.path }],
        prepare: async () => ({
          kind: "schedule-single" as const,
          process: bound.process,
          member,
          input: { specJson: composed.specJson, source: composed.source },
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const prepared = execution.prepared;
        if (prepared.kind === "schedule-single") {
          const applied = scheduleApplyResSchema.parse(
            yield* invokeNative(ctx, execution, "schedule.apply", prepared.input, prepared.process),
          );
          return {
            executionContext: lifetimeOf(ctx),
            batch: false,
            member: prepared.member,
            succeeded: 1,
            failed: 0,
            members: [
              { pod: prepared.member.pod, path: prepared.member.path, success: true, ...applied },
            ],
          };
        }
        // Batch members run sequentially, never pretending atomicity (CmdScheduleManager.cs:434-453).
        const members: ScheduleMemberReceipt[] = [];
        for (const item of prepared.items) {
          const outcome = yield* invokeNative(
            ctx,
            execution,
            "schedule.apply",
            item.input,
            prepared.process,
          ).pipe(
            Effect.map(
              (raw): ScheduleMemberReceipt => ({
                pod: item.member.pod,
                path: item.member.path,
                success: true,
                ...scheduleApplyResSchema.parse(raw),
              }),
            ),
            Effect.catch((error) =>
              Effect.succeed<ScheduleMemberReceipt>({
                pod: item.member.pod,
                path: item.member.path,
                success: false,
                error: errorText(error),
              }),
            ),
          );
          members.push(outcome);
        }
        const succeeded = members.filter((m) => m.success).length;
        return {
          executionContext: lifetimeOf(ctx),
          batch: true,
          member: prepared.member,
          succeeded,
          failed: members.length - succeeded,
          members,
        };
      }),
  });

  const scheduleCapture = command(commands["schedule.capture"], preparedScheduleCaptureSchema, {
    bind: async (ctx) => {
      const input = scheduleCaptureInputSchema.parse(ctx.admission.input);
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
          yield* invokeNative(
            ctx,
            execution,
            "schedule.capture",
            { scheduleId: prepared.scheduleId } satisfies ScheduleCapture.Req.Request,
            prepared.process,
          ),
        );
        const path =
          prepared.path ??
          `${SCHEDULE_MEMBER_DIR}${sanitizeName(captured.scheduleName)}-${stamp(prepared.at)}.json`;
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

  const familyApply = command(commands["family.apply"], preparedFamilyApplySchema, {
    seal: (prepared) => ({ request: prepared.input }),
    bind: async (ctx) => {
      const parsed = familyApplyInputSchema.parse(ctx.admission.input);
      if (!parsed.member) throw refused("Choose a Pod family member first.");
      const member = parsed.member;
      const [bound, pods] = await Promise.all([nativeBinding(ctx, true), podsFor(ctx)]);
      const composed = await composeMemberForApply(deps, member, pods);
      const rawPlan = await runPods(
        deps,
        readBridge(
          bridge,
          { session: bound.session.sessionId, key: bound.act.key, fence: bound.act.fence },
          "family.plan",
          {
            specJson: composed.specJson,
            ...(parsed.executionOptions ? { executionOptions: parsed.executionOptions } : {}),
          } satisfies FamilyPlan.Req.Request,
        ),
      ).catch((error) => {
        throw refused(`family.plan failed: ${errorText(error)}`);
      });
      const plan = familyPlanResSchema.parse(rawPlan);
      if (plan.diagnostics.length > 0)
        throw refused(
          plan.diagnostics.map((d) => `${d.code} · ${d.path} — ${d.message}`).join("; "),
        );
      const entry = plan.families[0];
      if (!entry) throw refused("family.plan returned no target family.");
      if (entry.refusals.length > 0)
        throw refused(entry.refusals.map((r) => `${r.code} · ${r.path} — ${r.message}`).join("; "));
      if (entry.familyId == null || !entry.planHash)
        throw refused(
          `family.plan produced no sealable familyId/planHash for ${entry.familyName}.`,
        );
      const runDir = await sourceRunDirectory(member.pod, deps, pods);
      return {
        consumes: [...bound.consumes, ...composed.consumes],
        effects: [{ kind: "directory" as const, path: runDir.path }],
        prepare: async () => ({
          kind: "family-apply" as const,
          process: bound.process,
          member,
          input: {
            specJson: composed.specJson,
            expectedPlanHashes: { [String(entry.familyId)]: entry.planHash },
            source: composed.source,
            ...(parsed.executionOptions ? { executionOptions: parsed.executionOptions } : {}),
            plan: JSON.stringify(plan),
          } satisfies FamilyApply.Req.Request & { plan: string },
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const prepared = execution.prepared;
        const applied = familyNativeApplyResultSchema.parse(
          yield* invokeNative(ctx, execution, "family.apply", prepared.input, prepared.process),
        );
        return { executionContext: lifetimeOf(ctx), member: prepared.member, native: applied };
      }),
  });

  const familyCapture = command(commands["family.capture"], preparedFamilyCaptureSchema, {
    bind: async (ctx) => {
      const input = familyCaptureInputSchema.parse(ctx.admission.input);
      const bound = await captureBind(ctx, true, input.pod, input.path);
      return {
        consumes: bound.consumes,
        effects: bound.effects,
        prepare: async () => ({
          kind: "family-capture" as const,
          process: bound.process,
          pod: input.pod,
          path: input.path ?? null,
          at: new Date().toISOString(),
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const prepared = execution.prepared;
        const captured = familyCaptureResSchema.parse(
          yield* invokeNative(
            ctx,
            execution,
            "family.capture",
            {} satisfies FamilyCapture.Req.Request,
            prepared.process,
          ),
        );
        const { unmodeled = [], ...model } = capturedModelSchema.parse(
          JSON.parse(captured.modelJson),
        );
        const content = `${JSON.stringify({ $schema: FAMILY_MODEL_SCHEMA, ...model }, null, 2)}\n`;
        const path =
          prepared.path ??
          familyMemberPath(`${sanitizeName(captured.familyName)}-${stamp(prepared.at)}`);
        const filed = yield* fileCapturedMember(
          ctx,
          execution,
          prepared.pod,
          path,
          content,
          prepared.at,
          "family.capture",
          { "unmodeled.json": `${JSON.stringify(unmodeled, null, 2)}\n` },
        );
        return {
          executionContext: lifetimeOf(ctx),
          ...filed,
          familyName: captured.familyName,
          unmodeledCount: captured.unmodeledCount,
          coverage: captured.coverage,
          issues: captured.issues,
        };
      }),
  });

  return {
    "schedule.apply": scheduleApply,
    "schedule.capture": scheduleCapture,
    "family.apply": familyApply,
    "family.capture": familyCapture,
  };
}
