import {
  bindWork,
  sameOpenFence,
  workHandleSchema,
  workKey,
  type Consumed,
  type Tool,
} from "@pe/host-contracts/agent";
import { SHEET_COMMANDS, type SheetSlotData } from "@pe/host-contracts/agent/slots";
import { domainDataSchema, schemaOf } from "@pe/host-contracts/agent/slots/sheet";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { commands, tools } from "@pe/product-catalog/actions";
import { Effect } from "effect";
import { z } from "zod";

import { subjectOf, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import type {
  RevitApplyParameterValues,
  RevitDetailParameterValues,
} from "@pe/host-contracts/generated";
import {
  computeWriteSeal,
  defineWorkWrite,
  Refused,
  sealDiff,
  sealedMarkProbe,
  selectPreviewReceipt,
  workWriteEnvelope,
  type Command as CoreCommand,
  type RevitFleet,
} from "@pe/host-core";
import {
  confirmable,
  consumedWork,
  openProductDocument,
  productDecode,
  productIO,
  productRefusal,
  productTry,
  readProductWork,
  stepResult,
  type ProductDocumentMark,
} from "@pe/host-internal/product-command";
import type { RouteWorkspace } from "@pe/runtime";
import type { DocumentMarks } from "../document-marks.ts";
import { projectReader } from "../fleet-helpers.ts";

function schemaOfData(domain: z.output<typeof domainDataSchema>): z.ZodType {
  if ("shape" in domain) return z.fromJSONSchema(domain.shape);
  if (domain.kind === "object")
    return z.strictObject(
      Object.fromEntries(
        Object.entries(domain.fields).map(([key, value]) => [key, schemaOfData(value)]),
      ),
    );
  if (domain.kind === "options") return z.string().min(1);
  return schemaOf(domain);
}

/*
 * The host side of the sheet slot (ADR 0030 rule 4; ADR 0035 rule 3). One pair, `sheet.plan` and
 * `sheet.apply`, serves every route whose sheet uses `parameter` bindings: `sheet.plan` reads
 * `revit.detail.parameter-values` (no transaction) and seals `expected`; `sheet.apply` rechecks
 * the seal and dispatches `revit.apply.parameter-values` through `step.native`.
 */

const PLAN_LEAF = "revit.detail.parameter-values";
const APPLY_LEAF = "revit.apply.parameter-values";

type Edit = RevitDetailParameterValues.Req.ParameterValueEdit;
interface SheetWrite {
  readonly binding: string;
  readonly subject: SubjectRefCode;
  readonly uniqueId: string;
  readonly parameter: string;
  readonly value: unknown;
  readonly unit?: string;
}

const get = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;

const uniqueIdOf = (subject: string) => {
  try {
    const ref = subjectOf(subject as SubjectRefCode);
    if (ref.keyKind !== "UniqueId" || ref.placement || ref.sub)
      throw productRefusal(`${subject} is not an element's UniqueId`);
    return String(ref.key);
  } catch (error) {
    if (error instanceof Refused) throw error;
    return subject;
  }
};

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
        throw productRefusal(`${name}: ${parsed.error.issues[0]?.message}`, "sheet.invalid");
    }
  }
}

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

const planEdit = (write: SheetWrite): Edit => ({
  elementId: 0,
  uniqueId: write.uniqueId,
  parameterName: write.parameter,
  value: String(write.value),
  ...(write.unit ? { unit: write.unit } : {}),
});

type SheetDependencies = { workspace?: RouteWorkspace; marks?: DocumentMarks };

function parameterExecutor(
  fleet: RevitFleet["Service"],
  deps: SheetDependencies,
  key: (typeof SHEET_COMMANDS)[keyof typeof SHEET_COMMANDS],
  mark?: ProductDocumentMark,
): CoreCommand<any, any> {
  const contract = commands[key];
  const previewOnly = key === SHEET_COMMANDS.plan;
  return defineWorkWrite(
    { key, input: contract.input },
    {
      bind: (admission, ctx) =>
        Effect.gen(function* () {
          const opening = yield* openProductDocument(ctx.target);
          const handle = admission.work;
          const route = handle.key.route;
          if (
            handle.key.binding !== "document" ||
            workKey(handle.key) !== workKey(bindWork(route, opening.act.key))
          )
            return yield* productRefusal(
              `Expected ${route} Work for the selected document.`,
              "work.target",
            );
          const workSpec =
            deps.workspace?.spec(route) ??
            (Object.values(tools) as readonly Tool[]).find((t) => t.work?.route === route)?.work;
          if (!workSpec)
            return yield* productRefusal(
              `No Work is registered for route ${route}`,
              "work.unavailable",
            );
          const sheet = deps.workspace?.sheet(route);
          if (!sheet)
            return yield* productRefusal(
              `Route ${route} declares no sheet slot`,
              "sheet.undeclared",
            );
          const places = Object.values(sheet.bindings).map(({ home }) => home.at);
          if (places.includes("store") || !places.includes("parameter"))
            return yield* productRefusal(
              `No sheet executor for Work route ${route}`,
              "sheet.executor-unknown",
            );
          const doc = yield* readProductWork(workSpec.schema, handle);
          const selected = previewOnly
            ? undefined
            : selectPreviewReceipt(
                (yield* ctx.readReceipts({ id: ctx.previewRef, document: opening.act.key })).filter(
                  (r) => {
                    const own = workHandleSchema.safeParse(r.input.work).data?.key;
                    return (
                      r.target.kind === "document" &&
                      "fence" in r.target &&
                      sameOpenFence(r.target.fence, opening.act.fence) &&
                      (!r.target.session || r.target.session === opening.sessionId) &&
                      (ctx.previewRef || (own && workKey(own) === workKey(handle.key)))
                    );
                  },
                ),
                SHEET_COMMANDS.plan,
                opening.act,
                ctx.by.caller,
                ctx.previewRef,
              );
          if (selected instanceof Refused) return yield* selected;
          const writes = yield* productTry("sheet.invalid", () => sheetWrites(sheet, doc));
          if (!writes.length)
            return yield* productRefusal(
              "Nothing to write: stage a parameter cell first",
              "sheet.empty",
            );
          const reader = yield* projectReader(fleet, opening.act, deps.marks);
          const rawRead = yield* reader.read(PLAN_LEAF, { edits: writes.map(planEdit) });
          const read = yield* productDecode(
            nativeResponseSchema(PLAN_LEAF),
            rawRead,
            "sheet.plan-invalid",
          );
          const refusals = read.results.filter((r) => !r.ok);
          if (refusals.length)
            return yield* productRefusal(
              refusals
                .map((r) => {
                  const write = writes[r.index];
                  return write
                    ? `${write.parameter} on ${write.uniqueId}: ${r.error}`
                    : `edit #${r.index}: ${r.error}`;
                })
                .join("; "),
              "sheet.plan-refused",
            );
          if (read.results.length !== writes.length)
            return yield* productRefusal(
              `Parameter plan returned ${read.results.length} result(s) for ${writes.length} edit(s).`,
              "sheet.plan-invalid",
              502,
            );
          const edits: RevitApplyParameterValues.Req.Request["edits"] = [];
          const before: NonNullable<(typeof read.results)[number]["current"]>[] = [];
          for (let i = 0; i < read.results.length; i++) {
            const current = read.results[i]?.current;
            const write = writes[i];
            if (!current || !write)
              return yield* productRefusal(
                `Parameter plan omitted current value for edit #${i}.`,
                "sheet.plan-invalid",
                502,
              );
            edits.push({
              ...planEdit(write),
              elementId: current.elementId,
              parameterId: current.parameterId,
              expected: current,
            });
            before.push(current);
          }
          const request: RevitApplyParameterValues.Req.Request = { edits };
          const evidence = { before };
          const tokens =
            !previewOnly && sheet.draft
              ? writes.flatMap((write) => {
                  const token = confirmable(ctx.mintConfirmation, handle, doc, [
                    ...write.binding.split("."),
                    write.subject,
                  ]);
                  return token ? [token] : [];
                })
              : [];
          const editable =
            "editable" in workSpec ? (workSpec.editable as readonly (readonly string[])[]) : [];
          const consumes: Consumed[] = [consumedWork(handle, doc, [], editable)];
          const current = mark
            ? yield* productIO("document.mark", () => mark(opening.act))
            : { observedSince: null, changedAt: opening.openDoc.changeRevision };
          const input = { doc, ...admission };
          const seal = computeWriteSeal({
            caller: ctx.by.caller,
            request,
            input,
            work: handle,
            incarnation: opening.target,
            documentMark: { ...opening.act, ...current },
            evidence,
            consumed: consumes.filter(
              (item): item is Exclude<Consumed, { kind: "document-mark" }> =>
                item.kind !== "document-mark",
            ),
          });
          const changed = selected ? sealDiff(selected.seal, seal) : [];
          if (changed.length)
            return yield* productRefusal(
              `Plan changed; plan the current Work again (${changed.join(", ")})`,
              "preview.stale",
            );
          return {
            prepared: {
              opening,
              writes: [...writes],
              before,
              derivedRequest: request,
              evidence,
              input,
              seal,
              previewOnly,
              tokens,
            },
            target: opening.target,
            previewRef: selected?.preview.id,
            claims:
              previewOnly || !selected
                ? []
                : [{ kind: "receipt" as const, id: selected.preview.id }],
            consumes: [...consumes, ...sealedMarkProbe(opening.act.key, selected?.seal)],
            footprint: previewOnly ? [] : [{ kind: "document" as const, key: opening.act.key }],
          };
        }),
      run: (p, step) =>
        Effect.gen(function* () {
          if (p.previewOnly)
            return { result: workWriteEnvelope(p, { writes: p.writes, before: p.before }) };
          const dispatched = yield* step.native({
            key: APPLY_LEAF,
            sessionId: p.opening.sessionId,
            target: p.opening.act,
            body: p.derivedRequest,
          });
          const body = yield* stepResult(dispatched);
          if (p.tokens.length) {
            yield* step.confirm(
              p.tokens.map((token) => ({
                token,
                evidence: { kind: "op-attempt" as const, stepId: dispatched.stepId },
              })),
            );
          }
          return { result: workWriteEnvelope(p, body) };
        }),
    },
  );
}

export function sheetExecutors(
  fleet: RevitFleet["Service"],
  deps: SheetDependencies,
  mark?: ProductDocumentMark,
): Record<string, CoreCommand<any, any>> {
  return Object.fromEntries(
    Object.values(SHEET_COMMANDS).map((key) => [key, parameterExecutor(fleet, deps, key, mark)]),
  );
}
