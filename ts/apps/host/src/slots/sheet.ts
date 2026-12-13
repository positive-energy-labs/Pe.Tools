import { Effect } from "effect";
import { z } from "zod";
import {
  canonicalRouteInput,
  documentKeySchema,
  nativeProcessSchema,
  type Claim,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { commands } from "@pe/product-catalog/actions";
import { SHEET_COMMANDS, schemaOfData, type SheetSlotData } from "@pe/host-contracts/agent/slots";
import {
  subjectOf,
  uniqueIdSchema,
  type SubjectRefCode,
} from "@pe/host-contracts/agent/subject-ref";
import type {
  RevitApplyParameterValues,
  RevitDetailParameterValues,
} from "@pe/host-contracts/generated";
import {
  actFor,
  bindingStep,
  command,
  nativeStep,
  refused,
  type CommandExecutor,
  type CommandFleet,
} from "@pe/host-internal/product";
import type { RouteWorkspace } from "@pe/runtime";
import type { DocumentMarks } from "../document-marks.ts";
import { projectReader } from "../fleet-helpers.ts";
import type { SheetExecutors } from "../product-runtime.ts";
import type { WorkWriteContext } from "../work-write-boundary.ts";

/*
 * The host side of the sheet slot (ADR 0030 rule 4; ADR 0035 rule 3). One pair, `sheet.plan` and
 * `sheet.apply`, serves every route: the Work handle names the route, and the route's admitted sheet
 * names its bindings. A `parameter` binding plans through the Read `revit.detail.parameter-values`
 * (the value Revit holds now, no transaction) and applies through the generic ModelWrite
 * `revit.apply.parameter-values` with that evidence as `expected`. The Work write boundary
 * (`work-write-boundary.ts`) seals the plan and rechecks it at apply. Owner: slice 7.
 */

const PLAN_LEAF = "revit.detail.parameter-values";
const APPLY_LEAF = "revit.apply.parameter-values";

type Edit = RevitDetailParameterValues.Req.ParameterValueEdit;
type PlanData = RevitDetailParameterValues.Res.Response;
interface SheetWrite {
  readonly binding: string;
  readonly subject: SubjectRefCode;
  readonly uniqueId: string;
  readonly parameter: string;
  readonly value: unknown;
  readonly unit?: string;
}

/** A row key is a SubjectRef code; a Pod still keyed by a bare UniqueId (slice 5's codec gap) reads as that UniqueId. */
const uniqueIdOf = (subject: string) => {
  try {
    const ref = subjectOf(subject as SubjectRefCode);
    if (ref.keyKind !== "UniqueId" || ref.placement || ref.sub)
      throw refused(`${subject} is not an element's UniqueId`);
    return String(ref.key);
  } catch (error) {
    if (error instanceof Error && error.message.includes("is not an element")) throw error;
    return subject;
  }
};

/** Pure: the staged parameter writes a route's Work holds for its sheet, binding by binding then row by row. */
function sheetWrites(sheet: SheetSlotData, doc: unknown): readonly SheetWrite[] {
  validateSheetValues(sheet, doc);
  return Object.entries(sheet.bindings).flatMap(([binding, declared]) => {
    const home = declared.home;
    if (home.at !== "parameter") return [];
    const heldAt = binding.split(".").reduce(get, doc);
    const staged = heldAt && typeof heldAt === "object" ? heldAt : {};
    return Object.entries(staged).flatMap(([subject, held]) => {
      const value = sheet.draft ? get(get(held, "edit"), "value") : held;
      return value === undefined || value === null
        ? []
        : [
            {
              binding,
              subject: subject as SubjectRefCode,
              uniqueId: uniqueIdOf(subject),
              parameter: home.parameter,
              value,
              ...(declared.domain.kind === "number" && declared.domain.unit
                ? { unit: declared.domain.unit }
                : {}),
            },
          ];
    });
  });
}

const get = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
const sheetInput = z.looseObject({
  work: z.looseObject({ key: z.looseObject({ route: z.string() }) }),
  doc: z.unknown(),
});

/** Every staged value is decoded before the generic or route-specific native executor binds. */
function validateSheetValues(sheet: SheetSlotData, doc: unknown): void {
  for (const [name, b] of Object.entries(sheet.bindings)) {
    if (b.home.at === "setting") continue;
    const held = name.split(".").reduce(get, doc);
    const rows =
      b.per === "subject" ? Object.values(held && typeof held === "object" ? held : {}) : [held];
    for (const row of rows) {
      const value = sheet.draft ? get(get(row, "edit"), "value") : row;
      if (value == null) continue;
      const parsed = schemaOfData(b.domain).safeParse(value);
      if (!parsed.success)
        throw refused(`${name}: ${parsed.error.issues[0]?.message}`, "sheet.invalid");
    }
  }
}

const planEdit = (write: SheetWrite): Edit => ({
  elementId: 0,
  uniqueId: write.uniqueId,
  parameterName: write.parameter,
  value: String(write.value),
  ...(write.unit ? { unit: write.unit } : {}),
});

const prepared = z.object({
  process: nativeProcessSchema,
  target: documentKeySchema,
  writes: z.array(z.unknown()),
  request: z.unknown(),
  before: z.unknown(),
});

type SheetDependencies = { workspace?: RouteWorkspace; marks?: DocumentMarks };

type ParameterClaim = Extract<Claim, { kind: "parameter-target" }>;
const targetIdentity = z.object({
  uniqueId: z.string().trim().pipe(uniqueIdSchema),
  parameterId: z.union([z.int32().negative(), z.int().positive()]),
  sharedGuid: z.unknown().optional(),
});
const sharedGuid = z.guid().toLowerCase().nullish();

/** Claim resolved native identities only. Several staged cells can address one parameter. */
function parameterClaims(documentKey: DocumentKey, evidence: unknown): ParameterClaim[] {
  const before = get(evidence, "before");
  if (!Array.isArray(before))
    throw refused("Plan the current parameter sheet first", "preview.stale");
  const claims = new Map<string, ParameterClaim>();
  for (const row of before) {
    const parsed = targetIdentity.safeParse(row);
    if (!parsed.success)
      throw refused(
        "The planned parameter target identity is missing or invalid. Plan again.",
        "preview.stale",
      );
    const { uniqueId, parameterId } = parsed.data;
    const guid = sharedGuid.safeParse(parsed.data.sharedGuid);
    if (!guid.success)
      throw refused("The planned shared parameter GUID is invalid. Plan again.", "preview.stale");
    const parameterKey: ParameterClaim["parameterKey"] = guid.data
      ? { kind: "shared", guid: guid.data }
      : parameterId < 0
        ? { kind: "builtin", id: parameterId }
        : { kind: "definition", id: parameterId };
    const claim: ParameterClaim = {
      kind: "parameter-target",
      documentKey,
      ownerUniqueId: uniqueId,
      parameterKey,
    };
    claims.set(canonicalRouteInput(claim), claim);
  }
  return [...claims.values()];
}

/** The parameter half: one executor for every route whose sheet has `parameter` bindings. */
function parameterExecutor(
  bridge: CommandFleet,
  deps: SheetDependencies,
  key: (typeof SHEET_COMMANDS)[keyof typeof SHEET_COMMANDS],
): CommandExecutor {
  return command(commands[key], prepared, {
    seal: (p) => ({ request: p.request, evidence: { before: p.before } }),
    bind: async (ctx) => {
      if (ctx.admission.target.kind !== "document") throw refused("Exact document required");
      const selection = ctx.admission.target;
      const target = ctx.admission.target.key;
      const { work, doc } = sheetInput.parse(ctx.admission.input);
      const sheet = deps.workspace?.sheet(work.key.route);
      if (!sheet)
        throw refused(`Route ${work.key.route} declares no sheet slot`, "sheet.undeclared");
      return {
        effects: [{ kind: "document", key: target }],
        prepare: Effect.fn("Sheet.prepare")(function* () {
          const writes = sheetWrites(sheet, doc);
          if (!writes.length)
            throw refused("Nothing to write: stage a parameter cell first", "sheet.empty");
          const reader = yield* projectReader(
            bridge,
            "fence" in selection ? selection : target,
            deps.marks,
          );
          const read = (yield* reader.read(PLAN_LEAF, { edits: writes.map(planEdit) })) as PlanData;
          const refusals = read.results.filter((r) => !r.ok);
          if (refusals.length)
            throw refused(
              refusals
                .map(
                  (r) =>
                    `${writes[r.index]!.parameter} on ${writes[r.index]!.uniqueId}: ${r.error}`,
                )
                .join("; "),
              "sheet.plan-refused",
            );
          const request: RevitApplyParameterValues.Req.Request = {
            edits: read.results.map((r, i) => ({
              ...planEdit(writes[i]!),
              elementId: r.current!.elementId,
              parameterId: r.current!.parameterId,
              expected: r.current!,
            })),
          };
          return {
            target,
            process: reader.process,
            writes: [...writes],
            request,
            before: read.results.map((r) => r.current),
          };
        }),
      };
    },
    run: (ctx, execution) => {
      const { target, request, writes, before } = execution.prepared;
      // The plan read happened in prepare; the review draws each write beside the value Revit holds now.
      if (key === SHEET_COMMANDS.plan)
        return Effect.succeed({ writes, before, evidence: { before } });
      return execution.step(
        "native",
        APPLY_LEAF,
        request,
        (id) =>
          nativeStep(
            bridge,
            { key: target, act: actFor(ctx, APPLY_LEAF) },
            APPLY_LEAF,
            request,
            id,
          ),
        { process: execution.prepared.process },
      );
    },
  });
}

const preparedBy = z.object({ route: z.string().nullable(), value: z.unknown() });
const missingExecutor = (route: string) =>
  refused(`No sheet executor for Work route ${route}`, "sheet.executor-unknown");

export function sheetExecutors(
  bridge: CommandFleet,
  deps: SheetDependencies,
  sheets: SheetExecutors = new Map(),
): Record<string, CommandExecutor> {
  return Object.fromEntries(
    Object.values(SHEET_COMMANDS).map((key) => {
      const parameters = parameterExecutor(bridge, deps, key);
      const inner = (value: unknown) => {
        const prepared = preparedBy.parse(value);
        const executor = prepared.route === null ? parameters : sheets.get(prepared.route)?.[key];
        if (!executor) throw missingExecutor(prepared.route!);
        return { executor, value: executor.prepared.parse(prepared.value) };
      };
      const executor: CommandExecutor = {
        definition: commands[key],
        prepared: preparedBy,
        sealInput: preparedBy,
        seal: (value) => {
          const { executor, value: parsed } = inner(value);
          return executor.seal!(parsed);
        },
        bind: async (ctx: WorkWriteContext) => {
          const { work, doc } = sheetInput.parse(ctx.admission.input);
          const { route } = work.key;
          const sheet = deps.workspace?.sheet(route);
          const owner = sheets.get(route);
          if (!sheet && !owner)
            throw refused(`Route ${route} declares no sheet slot`, "sheet.undeclared");
          if (sheet) {
            if (!owner) {
              // Only an explicitly parameter-backed sheet can use the platform executor.
              const places = Object.values(sheet.bindings).map(({ home }) => home.at);
              if (places.includes("store") || !places.includes("parameter"))
                throw missingExecutor(route);
            }
            validateSheetValues(sheet, doc);
          }
          const bound = await (owner ? owner[key] : parameters).bind(ctx);
          const { target } = ctx.admission;
          return {
            ...bound,
            claims: [
              ...(bound.claims ?? []),
              ...(!owner && key === SHEET_COMMANDS.apply && target.kind === "document"
                ? parameterClaims(target.key, ctx.previewEvidence)
                : []),
            ],
            prepare: () =>
              Effect.map(
                bindingStep(() => bound.prepare?.()),
                (value) => ({
                  route: owner ? route : null,
                  value,
                }),
              ),
          };
        },
        run: (ctx, execution) => {
          const { executor, value } = inner(execution.prepared);
          return executor.run(ctx, { ...execution, prepared: value });
        },
        // The routed product declares what its own write retires.
        retire: (prepared, outcomes, input) => {
          const { executor, value } = inner(prepared);
          return executor.retire?.(value, outcomes, input) ?? [];
        },
      };
      return [key, executor];
    }),
  );
}
