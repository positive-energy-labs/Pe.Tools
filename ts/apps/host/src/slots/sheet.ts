import {
  bindWork,
  workKey,
  PARAMETER_VALUES_ROUTE,
  parameterValuesDocSchema,
  suggestionsWaitingText,
  type ParameterValuesDoc,
  type Consumed,
  type Tool,
} from "@pe/host-contracts/agent";
import { SHEET_COMMANDS, type SheetSlotData } from "@pe/host-contracts/agent/slots";
import { domainDataSchema, schemaOf } from "@pe/host-contracts/agent/slots/sheet";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { commands, tools } from "@pe/product-catalog/actions";
import { Effect } from "effect";
import { z } from "zod";

import { subjectOf, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import type {
  RevitApplyParameterValues,
  RevitDetailParameterValues,
} from "@pe/host-contracts/generated";
import {
  parameterVerdicts,
  computeWriteSeal,
  consumedWorkSubset,
  WorkRead,
  defineCommand,
  Refused,
  sealDiff,
  sealedMarkProbe,
  selectPreviewReceipt,
  Work,
  workWriteEnvelope,
  type Command as CoreCommand,
  type RevitFleet,
} from "@pe/host-core";
import {
  verifyDocumentMark,
  openProductDocument,
  productDecode,
  productRefusal,
  productTry,
  stepResult,
  type ProductDocumentMark,
} from "@pe/host-internal/product-command";
import { settingsFileExecutors, type SettingsFileDependencies } from "../settings-file-work.ts";
import { latestWritten } from "@pe/host-contracts/put-back";
import {
  planParameterValues,
  putBackParameterValues,
  putBackWrite,
  writtenCells,
} from "@pe/host-internal/put-back";
import { fleetCurrentDocumentEffect } from "../fleet-helpers.ts";

export function schemaOfData(domain: z.output<typeof domainDataSchema>): z.ZodType {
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

const APPLY_LEAF = "revit.apply.parameter-values";

type Edit = RevitDetailParameterValues.Req.ParameterValueEdit;
interface SheetWrite {
  readonly binding: string;
  readonly subject: string;
  readonly parameterId?: number;
  readonly scope?: string;
  readonly expected?: Edit["expected"];
  readonly clear?: true;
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
              subject,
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

function sharedWrites(doc: ParameterValuesDoc): SheetWrite[] {
  return Object.entries(doc.targets).flatMap(([subject, { target, name, observed, edit }]) => {
    if (!edit) return [];
    const value = edit.value;
    return [
      {
        binding: "targets",
        subject,
        uniqueId: target.stableTargetId,
        scope: target.scope,
        parameter: name ?? String(target.parameterId),
        parameterId: target.parameterId,
        expected: observed,
        value: typeof value === "object" ? value.value : value,
        ...(typeof value === "object" && { unit: value.unit }),
        ...(edit.delete && { clear: true as const }),
      },
    ];
  });
}

const change = (write: SheetWrite) =>
  write.clear
    ? { clear: true }
    : {
        value: String(write.value),
        ...(write.unit ? { unit: write.unit } : {}),
      };

const planEdit = (write: SheetWrite): Edit => ({
  elementId: write.expected?.elementId ?? 0,
  uniqueId: write.uniqueId,
  ...(write.parameterId === undefined
    ? { parameterName: write.parameter }
    : { parameterId: write.parameterId, expected: write.expected }),
  ...change(write),
});

const pathOf = (write: SheetWrite, draft: boolean) => [
  ...write.binding.split("."),
  write.subject,
  ...(draft ? ["edit"] : []),
];

type SheetDependencies = SettingsFileDependencies;

function parameterExecutor(
  fleet: RevitFleet["Service"],
  deps: SheetDependencies,
  key: (typeof SHEET_COMMANDS)[keyof typeof SHEET_COMMANDS],
  mark?: ProductDocumentMark,
): CoreCommand<any, any> {
  const contract = commands[key];
  const settings = settingsFileExecutors(fleet, deps)["settings.apply"];
  const previewOnly = key === SHEET_COMMANDS.plan;
  return defineCommand(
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
          const selected = previewOnly
            ? undefined
            : yield* selectPreviewReceipt(ctx, SHEET_COMMANDS.plan, opening, handle);
          const prior = selected?.preview.consumes.find((item) => item.kind === "work")?.probe;
          const live = yield* (yield* WorkRead).get(handle.key);
          if (handle.revision !== live.revision && handle.revision !== prior?.handle.revision)
            return yield* productRefusal(
              `Work moved to revision ${live.revision} since you read it. Read route:${route} again and send its handle as input.work.`,
              "action.stale_revision",
            );
          const shared = route === PARAMETER_VALUES_ROUTE;
          const targets = admission.targets;
          if (!targets?.length)
            return yield* productRefusal(
              `This write names no parameters. Read route:${route} and pass the staged ones to write as input.targets.`,
              "sheet.empty",
            );
          const sheet = deps.workspace?.sheet(route);
          let all: readonly SheetWrite[];
          if (shared) {
            const doc = yield* productDecode(parameterValuesDocSchema, live.doc, "work.invalid");
            const waiting = targets.filter((key) => doc.targets[key]?.suggestion).length;
            if (waiting)
              return yield* productRefusal(
                suggestionsWaitingText(waiting, route),
                "work.suggestions-waiting",
              );
            all = sharedWrites(doc);
          } else {
            const workSpec =
              deps.workspace?.spec(route) ??
              (Object.values(tools) as readonly Tool[]).find((t) => t.work?.route === route)?.work;
            if (!workSpec || !sheet)
              return yield* productRefusal(
                `Route ${route} declares no sheet slot`,
                "sheet.undeclared",
              );
            const places = Object.values(sheet.bindings).map(({ home }) => home.at);
            if (places.includes("store") || !places.includes("parameter"))
              return yield* productRefusal(
                `No sheet executor for Work route ${route} and selection`,
                "sheet.executor-unknown",
              );
            const doc = yield* productDecode(workSpec.schema, live.doc, "work.invalid");
            all = yield* productTry("sheet.invalid", () => sheetWrites(sheet, doc));
          }
          if (
            admission.settings &&
            (!shared ||
              admission.settings.work.key.binding !== "file" ||
              admission.settings.work.key.file.home !== "firm")
          )
            return yield* productRefusal(
              "Only shared parameter Work can include a firm settings file.",
            );
          const file =
            admission.settings &&
            (yield* settingsFileExecutors(fleet, deps, admission.settings.fields)[
              "settings.apply"
            ].bind(commands["settings.apply"].input.parse({ work: admission.settings.work }), ctx));
          const draft = shared || !!sheet?.draft;

          const reviewed = prior && new Set(prior.paths.map((path) => JSON.stringify(path)));
          const writes = all.filter(
            (write) =>
              targets.includes(write.subject) &&
              (!reviewed || reviewed.has(JSON.stringify(pathOf(write, draft)))),
          );
          if (targets.length !== writes.length || (prior && prior.paths.length !== writes.length))
            return yield* productRefusal(
              `input.targets must name each staged target of route:${route} once, the same ones as the plan. Read it again, then run op:${SHEET_COMMANDS.plan} with those targets.`,
              "preview.stale",
            );
          if (!writes.length)
            return yield* productRefusal(
              "Nothing to write: stage a parameter cell first",
              "sheet.empty",
            );
          const reviewedWork = {
            key: handle.key,
            revision: prior?.handle.revision ?? handle.revision,
          };
          const subset = yield* consumedWorkSubset(
            reviewedWork,
            live.doc,
            writes.map((write) => pathOf(write, draft)),
            live.revision,
          );
          const expectedDocumentKey = opening.act.key;
          yield* fleetCurrentDocumentEffect(fleet, opening.target, "project");
          const evidence = yield* planParameterValues(opening.target, key, writes.map(planEdit));
          const { before } = evidence;
          const edits: RevitApplyParameterValues.Req.Request["edits"] = [];
          for (const [i, current] of before.entries()) {
            const write = writes[i]!;
            if (
              shared &&
              (current.uniqueId !== write.uniqueId ||
                current.parameterId !== write.parameterId ||
                current.scope !== write.scope)
            )
              return yield* productRefusal(
                `A planned parameter now belongs to another element or type. Read route:${route} again and run op:${SHEET_COMMANDS.plan} again.`,
                "preview.stale",
              );
            edits.push({
              ...change(write),
              uniqueId: current.uniqueId,
              elementId: current.elementId,
              parameterId: current.parameterId,
              expected: current,
            });
          }
          const request: RevitApplyParameterValues.Req.Request = {
            edits,
            expectedDocumentKey,
            ...(file && { atomic: true }),
          };
          const consumed = [subset.consumed, ...(file?.consumes ?? [])].filter(
            (item): item is Exclude<Consumed, { kind: "document-mark" }> =>
              item.kind !== "document-mark",
          );
          const retirementCells =
            !previewOnly && draft
              ? subset.cells.map((cell, parameter) => ({ ...cell, proof: { parameter } }))
              : [];
          yield* verifyDocumentMark(opening, mark);
          const input = {
            work: reviewedWork,
            readWorks: admission.readWorks,
            cells: subset.cells,
            ...(file && { settings: file.prepared.request }),
          };
          const seal = computeWriteSeal({
            caller: ctx.by.caller,
            request,
            input,
            work: reviewedWork,
            incarnation: { target: opening.target, host: ctx.incarnation },
            documentMark: opening.mark,
            evidence,
            consumed,
          });
          const changed = selected ? sealDiff(selected.seal, seal) : [];
          if (changed.length)
            return yield* productRefusal(
              `Plan changed (${changed.join(", ")}). Run op:${SHEET_COMMANDS.plan} again and pass the new receipt's id as input.previewRef.`,
              "preview.stale",
            );
          return {
            prepared: {
              opening,
              file,
              writes,
              planId: ctx.admissionId,
              derivedRequest: request,
              evidence,
              input,
              seal,
              previewOnly,
              retirementCells,
            },
            retirementCells: previewOnly
              ? []
              : [...retirementCells, ...(file?.retirementCells ?? [])],
            target: opening.target,
            previewRef: selected?.preview.id,
            claims: [],
            consumes: [...consumed, ...sealedMarkProbe(seal.documentMark)],
            footprint: previewOnly
              ? []
              : [{ kind: "document" as const, key: opening.act.key }, ...(file?.footprint ?? [])],
          };
        }),
      run: (p, step) =>
        Effect.gen(function* () {
          if (p.previewOnly)
            return {
              result: workWriteEnvelope(p, { writes: p.writes, ...p.evidence }),
              stagedPlan: Work.stagePlan(
                p.planId,
                "sheet-apply",
                p.opening.mark,
                p.derivedRequest,
                p.writes,
              ),
            };
          const dispatched = yield* step.native({
            key: APPLY_LEAF,
            cells: p.retirementCells,
            sessionId: p.opening.sessionId,
            target: p.opening.act,
            body: p.derivedRequest,
          });
          const body = yield* productDecode(
            nativeResponseSchema(APPLY_LEAF),
            yield* stepResult(dispatched),
            "native.result",
          );
          if (body.dryRun || (body.documentKey != null && body.documentKey !== p.opening.act.key))
            return yield* productRefusal(
              "Revit did not confirm the write document.",
              "document.stale",
            );
          if (!p.file) return { result: workWriteEnvelope(p, body) };
          const partial = (error: string) =>
            new Refused({
              next: { kind: "again" },
              problem: "sheet.incomplete",
              status: 409,
              message: error,
              result: workWriteEnvelope(p, { parameters: body, settings: { ok: false, error } }),
            });
          if (
            parameterVerdicts(p.derivedRequest, body).filter((s) => s === "committed").length !==
            p.retirementCells.length
          )
            return yield* partial(
              "Revit did not confirm every reviewed parameter. Settings were not written.",
            );
          const saved = yield* settings
            .run(p.file.prepared, step)
            .pipe(Effect.mapError((failure) => partial(failure.message)));
          return {
            result: workWriteEnvelope(p, {
              parameters: body,
              settings: { ok: true, file: saved.result },
            }),
          };
        }),
    },
  );
}

export function sheetExecutors(
  fleet: RevitFleet["Service"],
  deps: SheetDependencies,
  mark?: ProductDocumentMark,
): Record<string, CoreCommand<any, any>> {
  const cellsOf = writtenCells({ write: SHEET_COMMANDS.apply, putBack: "sheet.put-back" });
  const restore = (key: "sheet.plan-put-back" | "sheet.put-back") =>
    putBackWrite({
      contract: { key, ...commands[key] },
      work: {
        route: PARAMETER_VALUES_ROUTE,
        schema: parameterValuesDocSchema,
        editable: [["putBack"]],
      },
      mark,
      cellsOf,
      ...(key === "sheet.put-back" && {
        restore: {
          send: putBackParameterValues("Pe Restore Parameter Values"),
          settled: () => Effect.void,
        },
      }),
    });
  return {
    ...Object.fromEntries(
      Object.values(SHEET_COMMANDS).map((key) => [key, parameterExecutor(fleet, deps, key, mark)]),
    ),
    "sheet.written": defineCommand(
      { key: "sheet.written", input: commands["sheet.written"].input },
      {
        bind: (_, ctx) =>
          Effect.gen(function* () {
            const { target, act } = yield* openProductDocument(ctx.target);
            const prepared = latestWritten(yield* ctx.readReceipts({ document: act.key }), cellsOf);
            return { prepared, target, footprint: [], claims: [], consumes: [] };
          }),
        run: (values) => Effect.succeed({ result: { values } }),
      },
    ),
    "sheet.plan-put-back": restore("sheet.plan-put-back"),
    "sheet.put-back": restore("sheet.put-back"),
  };
}
