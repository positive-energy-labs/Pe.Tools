import { product as ductSystems } from "@pe/duct-systems-contract/product";
import { builtinCommands } from "@pe/host-contracts/agent/semantic-actions";
import { product as fans } from "@pe/fans-contract/product";
const fansTool = fans.tool;

import { canonicalRouteInput, isRecord, siblingWork, workKey } from "@pe/host-contracts/agent";

import { ductsDesign, ownerBlobReplacementSchema } from "@pe/duct-systems-contract/ducts";
import { ductsFirmSchema } from "@pe/ducts-contract/duct-inputs";
import { subjectOf, workHandleSchema } from "@pe/host-contracts/agent";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import { RequestIdentity, type RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { HEAVY_READ_KINDS } from "@pe/host-core/cache";
import {
  actFor,
  command,
  fleetRosterRow,
  io,
  nativeStep,
  refused,
  type CommandBody,
  type CommandCache,
  type CommandContext,
  type CommandFleet,
} from "@pe/host-internal/product";
import { Effect } from "effect";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { z } from "zod";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import type { RunPods } from "@pe/host-internal/pod-runner";
import type { DocumentActTarget, DocumentKey, NativeProcess } from "@pe/host-contracts/agent";
import type { HomeFiles } from "@pe/host-internal/home-files";
import { resolveCriteria } from "@pe/ducts-domain/calc/inputs";

import { firmLayer, workLayer, terminalFlowSlot, acquireSnapshotInputs } from "./ducts-inputs.ts";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import { resolveFirm } from "@pe/host-internal/read-graph";

import type { DuctsApply } from "@pe/host-contracts/generated";
import { rulingsRequest } from "@pe/ducts-domain/rulings";
import { ductWriteEvidence } from "@pe/ducts-domain/write-evidence";

export type DuctActionDependencies = {
  runPods?: RunPods;
  files: HomeFiles["Service"];
  nativeRead?: RevitRead["Service"];
  projectLifetime?: (target: DocumentKey | DocumentActTarget) => Promise<NativeProcess>;
  projectPointer?: (target: DocumentKey) => Promise<string | null | undefined>;
  cache?: CommandCache;
};
type ReadSnapshot = (selector: Record<string, unknown>) => Promise<DuctSnapshot>;
type Intent = {
  groups?: string[];
  walk?: { unitId: number; portIndex: number };
  fan?: { unitId: number; systemId: number };
};
type ReadNative = <K extends "ducts.snapshot.roster" | "ducts.snapshot.walk" | "ducts.tables">(
  key: K,
  input: unknown,
) => Promise<z.output<ReturnType<typeof nativeResponseSchema<K>>>>;
export interface DuctActionPreparation {
  flow?: Awaited<ReturnType<typeof terminalFlowSlot>>;
  intent: Intent;
  read: ReadSnapshot;
  readNative: ReadNative;
  snapshot: DuctSnapshot;
  design: import("@pe/duct-systems-contract/ducts").DuctsDesign;
  doc: import("@pe/ducts-contract/system-work").DuctsRouteDocument;
  fans: import("@pe/fans-contract/fans").FansRouteDocument;
  firm: import("@pe/ducts-contract/duct-inputs").DuctsFirm;
  pointer: string | null | undefined;
  deps: DuctActionDependencies;
  runPods: RunPods;
  bridge: CommandFleet;
  appliedAt: string | undefined;
}
const ductCommands = {
  ...ductSystems.tool.commands,
  "sheet.plan": builtinCommands["sheet.plan"],
  "sheet.apply": builtinCommands["sheet.apply"],
};

export interface DuctAction {
  snapshot: (intent: Intent, read: ReadSnapshot) => Promise<DuctSnapshot>;
  derive: (input: DuctActionPreparation) => Promise<{
    input: object;
    dependencies: unknown;
    cells?: readonly (readonly [string, string])[];
    subjects?: Record<string, string>;
    nothingToWrite?: boolean;
    labels?: Record<string, string>;
    claim?: { basis: string; requiredEspInWg: number };
  }>;
  entry: {
    key: string;
    native: string;
    refusePlan: ((value: unknown) => string | null) | null;
    retires: (
      input: Record<string, unknown>,
      value: unknown,
      subjects: Record<string, string>,
      cells: [string, string][],
    ) => readonly import("@pe/host-contracts/agent").WorkPath[];
  };
}

const prepared = z.object({
  process: z.unknown(),
  input: z.record(z.string(), z.unknown()),
  dependencies: z.unknown(),
  replacement: ownerBlobReplacementSchema,
  nothingToWrite: z.boolean().optional(),
  subjects: z.record(z.string(), z.string()).default({}),
  cells: z.array(z.tuple([z.string(), z.string()])).default([]),
  labels: z.record(z.string(), z.string()).optional(),
  claim: z.object({ basis: z.string(), requiredEspInWg: z.number() }).optional(),
});
const targetOf = (ctx: CommandContext) => {
  if (ctx.admission.target.kind !== "document") throw refused("Exact document target required");
  return ctx.admission.target.key;
};
type Kind = "losses" | "heal" | "assign-fan";
/** plan seals (Read), rehearse rolls back (TransactRead, never seal authority), apply commits. */
type Phase = "plan" | "rehearse" | "apply";
const ductsRoute = ductSystems.tool.work.route,
  fansRoute = fansTool.work.route;

const rulingsDoor: Pick<DuctAction, "snapshot" | "derive" | "entry"> = {
  snapshot: (_intent, read) => read({ kind: "roster" }),
  derive: async ({ design, snapshot, appliedAt }) => ({
    ...rulingsRequest(design, snapshot, appliedAt ?? ""),
    dependencies: ductWriteEvidence(snapshot),
  }),
  entry: {
    key: "ducts.apply",
    native: "ducts.apply.plan",
    refusePlan: (value) =>
      nativeResponseSchema("ducts.apply.plan")
        .parse(value)
        .writes.some((w) => w.outcome === "refused")
        ? "refused"
        : null,
    // The rulings land with the store write, so its outcome retires every cell sent.
    retires: (_input, value, _subjects, cells) => {
      const { previewOnly, writes } = nativeResponseSchema("ducts.apply").parse(value);
      return !previewOnly &&
        writes.some(
          (w) => w.kind === "store" && (w.outcome === "written" || w.outcome === "unchanged"),
        )
        ? cells
        : [];
    },
  },
};
/** Each kind's sealed plan entry: the losses plan is the sheet pair's (slice 7). */
const PLAN_OF = {
  losses: "sheet.plan",
  heal: "ducts.plan-heal",
  "assign-fan": "ducts.plan-assign-fan",
} as const;
export function ductActionBody(
  action: DuctAction,
  owner: typeof fansTool | typeof ductSystems.tool,
  kind: Kind,
) {
  return (
    key: keyof typeof ductCommands,
    mode: Phase | "seal",
  ): CommandBody<DuctActionDependencies> =>
    (bridge, deps) =>
      ductActionExecutor(action, bridge, deps, owner, kind, key, mode);
}

/** Work is the only authored input. Plan, rehearsal and apply share the same derivation and journal. */
function ductActionExecutor(
  action: DuctAction,
  bridge: CommandFleet,
  deps: DuctActionDependencies,
  owner: typeof fansTool | typeof ductSystems.tool,
  kind: Kind,
  key: keyof typeof ductCommands,
  mode: Phase | "seal",
) {
  // Heal and fan plans use the apply's derivation. The seal boundary skips native dispatch.
  const phase = mode === "seal" ? "apply" : mode;
  const needOwner = (route: string) => {
    if (route !== owner.work.route)
      throw refused(`Expected ${owner.work.route} Work`, "work.target");
  };
  const bind = async (ctx: CommandContext, kind: Kind, phase: Phase) => {
    const target = targetOf(ctx);
    // The sheet pair takes the asking route's own handle (/ducts or /fans); the sibling comes from readWorks or the same document.
    const primary = ctx.admission.input.work as import("@pe/host-contracts/agent").WorkHandle;
    needOwner(primary.key.route);
    const siblings = z
      .strictObject({
        [ductsRoute]: workHandleSchema.optional(),
        [fansRoute]: workHandleSchema.optional(),
      })
      .optional()
      .parse(ctx.admission.input.readWorks);
    const ductsView =
      primary.key.route === ductsRoute || siblings?.[ductsRoute]
        ? null
        : await ctx.work.view(siblingWork(primary.key, ductsRoute), ductsRoute);
    const raw =
      primary.key.route === ductsRoute ? primary : (siblings?.[ductsRoute] ?? ductsView?.handle);
    if (!raw) throw refused("Ducts Work is unavailable", "work.unavailable");
    if (!deps.projectLifetime)
      throw refused("Ducts preparation requires a project lifetime", "document.unavailable");
    const runPods = deps.runPods;
    if (!runPods)
      throw refused("Ducts preparation requires the host Pods runtime", "read.unavailable");
    const selection = ctx.admission.target;
    const process = await deps.projectLifetime("fence" in selection ? selection : target);
    const doc = await ctx.selectWork(ductSystems.tool.work, raw, (_doc, cells) => ({
      edits: ductSystems.tool.work.editable,
      facts: [["workingPhase"]],
      cells: cells.filter(({ cell }) => cell.edit).map(({ path }) => path),
    }));
    // The persisted identity (workKey) decides "another document"; address case and Save As `from` are transport.
    const fanView = await ctx.work.view(siblingWork(raw.key, "fans"), "fans");
    if (!fanView) throw refused("Fans Work is unavailable", "work.unavailable");
    if (siblings?.[fansRoute] && workKey(siblings[fansRoute].key) !== workKey(fanView.handle.key))
      throw refused("Fans Work belongs to another document", "work.target");
    const fans = await ctx.selectWork(
      fansTool.work,
      siblings?.[fansRoute] ?? (primary.key.route === fansRoute ? primary : fanView.handle),
      (_doc, cells) => ({
        edits: fansTool.work.editable,
        cells: cells.filter(({ cell }) => cell.edit).map(({ path }) => path),
      }),
    );
    const design = ductsDesign(doc, fans);
    // The store's appliedAt is stamped at the plan and reused by apply, so an unchanged plan seals the same request.
    const plan = ctx.read
      .receipts()
      .filter(
        (r) =>
          r.key === PLAN_OF[kind] &&
          r.state === "succeeded" &&
          canonicalRouteInput(r.target) === canonicalRouteInput(ctx.admission.target),
      )
      .findLast((r) => phase !== "apply" || r.id === ctx.admission.id);
    const result = plan?.state === "succeeded" ? plan.result : undefined;
    const planValue = isRecord(result) ? result.value : undefined;
    const replacement =
      phase === "apply" && isRecord(planValue)
        ? ownerBlobReplacementSchema.parse(planValue.replacement)
        : undefined;
    const appliedAt =
      phase === "plan"
        ? new Date().toISOString()
        : plan?.state === "succeeded"
          ? (plan.result as { derivedRequest?: { store?: { appliedAt?: string } } }).derivedRequest
              ?.store?.appliedAt
          : undefined;
    return {
      consumes: [
        {
          kind: "incarnation" as const,
          probe: { target: ctx.admission.target, process },
          expected: true as const,
        },
      ],
      effects: phase === "apply" ? [{ kind: "document" as const, key: target }] : [],
      prepare: Effect.fn("Ducts.prepare")(function* () {
        const ductsScope = doc.writeIntent.edit?.value;
        const fanScope = fans.writeIntent.edit?.value;
        // The Work schema decoded each group SubjectRef; the engine speaks the group's own key.
        const intent = {
          ...ductsScope,
          groups: ductsScope?.groups?.map((code) => String(subjectOf(code).key)),
          walk: fanScope?.walk,
        };
        // 2b's refusal-aware layer over the owner-keyed firm file (the Pod firm door reads the same file).
        // The plan prices under the same tiers the sheet labels: the target model's project home, then the firm file.
        const pointer = deps.projectPointer ? yield* io(() => deps.projectPointer!(target)) : null;
        const settings = readSettingTiers("ducts", pointer);
        const firm = firmLayer(
          resolveFirm(yield* deps.files.firm("ducts"), ductsFirmSchema, {}),
          settings,
        );
        const criteria = resolveCriteria(workLayer(design), firm);
        const nativeRead = deps.nativeRead;
        if (!nativeRead)
          throw refused(
            "Ducts preparation requires the root native Read capability",
            "read.unavailable",
          );
        const readNative = <
          K extends "ducts.snapshot.roster" | "ducts.snapshot.walk" | "ducts.tables",
        >(
          key: K,
          input: unknown,
        ) =>
          runPods(
            nativeRead
              .native(key, {
                target: selection,
                request: nativeRequestSchema(key).parse(input),
                via: null,
              })
              .pipe(
                Effect.provideService(RequestIdentity, {
                  caller: ctx.caller,
                  requestId: ctx.admission.id,
                  readOnly: true,
                }),
                Effect.provide(FeedDepsNoopLayer),
                Effect.map((answer) => nativeResponseSchema(key).parse(answer.body)),
              ),
          );
        const { flow } = yield* io(() =>
          acquireSnapshotInputs(settings, (slots) =>
            readNative("ducts.snapshot.roster", {
              ...(Object.keys(slots).length ? { slots } : {}),
              selector: { kind: "roster" },
            }),
          ),
        );
        const read = (selector: Record<string, unknown>): Promise<DuctSnapshot> =>
          readNative(selector.kind === "roster" ? "ducts.snapshot.roster" : "ducts.snapshot.walk", {
            selector:
              selector.kind === "from"
                ? {
                    ...selector,
                    autoJoinGapIn: criteria.autoJoinGapIn.value,
                    candidateBoxIn: criteria.healBoxIn.value,
                  }
                : selector,
            slots: flow.slots,
          });
        const snapshot = yield* io(() => action.snapshot(intent, read));
        const derived = yield* io(() =>
          action.derive({
            flow,
            intent,
            read,
            readNative,
            snapshot,
            design,
            doc,
            fans,
            firm,
            pointer,
            deps,
            runPods,
            bridge,
            appliedAt,
          }),
        );
        return { process, ...derived, replacement };
      }),
    };
  };
  const run = (ctx: CommandContext, execution: ActionExecution, phase: Phase) =>
    Effect.gen(function* () {
      const p = prepared.parse(execution.prepared),
        target = targetOf(ctx);
      const { key: asked } = ctx.admission.input.work as {
        key: import("@pe/host-contracts/agent").WorkKey;
      };
      needOwner(asked.route);
      const { entry } = action;
      // Default slot initialization is bookkeeping, never an authored model change.
      if (p.nothingToWrite) {
        if (phase === "apply")
          throw refused("Nothing to write: no staged changes in the selected scope");
        return {
          value: {
            previewOnly: true,
            writes: [],
            counts: { planned: 0, written: 0, refused: 0, unchanged: 0 },
          },
          derivedRequest: p.input,
        };
      }
      // The losses plan reads through the native Read sibling; a rehearsal calls its rolled-back TransactRead;
      // only apply reaches the ModelWrite leaf. Heal and fan plans never get here: the write boundary seals them.
      const key = phase === "apply" ? entry.key : entry.native;
      const input = p.replacement ? { ...p.input, replacement: p.replacement } : p.input;
      const value = yield* execution.step(
        "native",
        key,
        input,
        (id) => nativeStep(bridge, { key: target, act: actFor(ctx, key) }, key, input, id),
        { process: p.process as import("@pe/host-contracts/agent").NativeProcess },
      );
      // Retain the review and its read evidence. A refusal blocks the whole intent at the write boundary;
      // bookkeeping and computed losses cannot authorize Apply while an authored edit is refused.
      if (phase !== "apply") {
        const refusal = entry.refusePlan?.(value);
        if (refusal)
          return {
            value,
            derivedRequest: p.input,
            planRefusalCode: "ducts.plan-refused",
            planRefusal: (value as DuctsApply.Res.Response).writes
              .filter((w) => w.outcome === "refused")
              .map(
                (w) =>
                  `${p.labels?.[String(w.id)] ?? "Requested write"}: ${w.reason}. ${/neither|missing|no .*parameter/i.test(w.reason ?? "") ? "Add the missing parameter to the family or map the value to an existing writable parameter." : "Resolve this refusal and Plan again."}`,
              )
              .join("; "),
          };
      }
      return {
        value,
        derivedRequest: p.input,
        ...(p.claim ? { claim: p.claim } : {}),
      };
    });
  return command(ductCommands[key], prepared, {
    // D9: an apply retires only the cells its own route owns, under the route that executed it.
    retire:
      phase === "apply"
        ? (p, outcomes, input) => {
            const value = outcomes.findLast(
              (o) => o.kind === "native" && o.key === action.entry.key,
            )?.result;
            if (value === undefined || p.nothingToWrite) return [];
            const { key: asked } = workHandleSchema.parse(input.work);
            const owned = owner.work.editable;
            const paths = action.entry
              .retires(p.input, value, p.subjects, p.cells)
              .filter((path) => owned.some((pattern) => pattern[0] === path[0]));
            return [{ work: asked, route: asked.route, paths }];
          }
        : undefined,
    sealOnly: mode === "seal" ? true : undefined,
    seal: (p) => ({ request: p.input, evidence: p.dependencies }),
    bind: (ctx) => bind(ctx, kind, phase),
    run: (ctx, execution) => run(ctx, execution, phase),
  });
}

export const ductsRefresh: CommandBody = (fleet, deps) =>
  command(ductSystems.tool.commands["ducts.refresh"], z.null(), {
    bind: async (ctx) => {
      targetOf(ctx);
      return { effects: [] };
    },
    run: (ctx) =>
      Effect.gen(function* () {
        const target = targetOf(ctx);
        // A refresh also retires the session-scoped bodies of the session that holds the document.
        const roster = yield* fleet.roster;
        const session = fleetRosterRow(roster, target)?.sessionId;
        if (deps.cache) {
          yield* deps.cache.invalidateScope(target, HEAVY_READ_KINDS.ductsRetained);
          if (session) yield* deps.cache.invalidateScope(session, HEAVY_READ_KINDS.ductsRetained);
        }
        return { target, refreshed: true };
      }),
  });

export const ductsRulings = ductActionBody(rulingsDoor, ductSystems.tool, "losses");
