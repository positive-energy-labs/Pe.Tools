import {
  latestWritten,
  writtenTargetKey,
  RECEIPTS_STAY,
  type CellsOf,
  type WrittenCell,
} from "@pe/host-contracts/put-back";
import { putBackInput } from "@pe/host-contracts/put-back-input";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import type { RevitDetailParameterValues } from "@pe/host-contracts/generated";
import type { ActionReceipt } from "@pe/host-contracts/agent";
import { RevitRead, parameterVerdicts } from "@pe/host-core";
import type { Refused, RetirementCellSpec, StepDispatched, StepRunner } from "@pe/host-core";
import { Effect } from "effect";
import { z } from "zod";
import {
  openProductDocument,
  productDecode,
  productRefusal,
  productWorkWrite,
  stepResult,
} from "./product-command.ts";

type Opening = Effect.Success<ReturnType<typeof openProductDocument>>;
type Prepared<V> = {
  readonly request: { readonly values: readonly V[] };
  readonly staged: RetirementCellSpec[];
};
const MOST_AT_ONCE = 500;
type PutBackRoute = "fans" | "parameter-values";
type WriteArgs<D> = Parameters<typeof productWorkWrite<D, Prepared<unknown>>>;

export const takeWritten = <V extends WrittenCell>(
  product: PutBackRoute,
  receipts: readonly ActionReceipt[],
  cellsOf: CellsOf<ActionReceipt, V>,
  asked: z.output<typeof putBackInput>["values"],
): Effect.Effect<V[], Refused> => {
  const written = latestWritten(receipts, cellsOf);
  const seen = new Set<string>();
  return Effect.forEach(asked, (want) => {
    const row = written.find(
      ({ receipt, value: { wrote } }) =>
        receipt === want.receipt &&
        wrote.uniqueId === want.uniqueId &&
        wrote.parameterId === want.parameterId,
    );
    if (row) {
      const key = writtenTargetKey(row.value.wrote);
      if (seen.has(key))
        return Effect.fail(productRefusal("Choose each parameter once.", "put-back.duplicate"));
      seen.add(key);
    }
    if (row?.stays)
      return Effect.fail(
        productRefusal(
          `${row.value.was.parameterName} on ${row.value.was.elementLabel} ${row.stays}.`,
          `${product}.put-back-blank`,
        ),
      );
    return row
      ? Effect.succeed(row.value)
      : Effect.fail(
          receipts.some(({ id }) => id === want.receipt)
            ? productRefusal(
                `That value was already put back or written again. Read ${product}.written again.`,
                `${product}.put-back-superseded`,
              )
            : productRefusal(
                `This computer has no receipt ${want.receipt}. ${RECEIPTS_STAY}`,
                `${product}.receipt-elsewhere`,
              ),
        );
  });
};

const restoreEdits = (values: readonly WrittenCell[]) =>
  values.map(({ was, wrote }) => ({
    elementId: wrote.elementId,
    uniqueId: wrote.uniqueId,
    parameterId: wrote.parameterId,
    expected: wrote,
    ...(was.hasValue || was.storageType === "String"
      ? { value: was.rawValue ?? "", rawInternal: true }
      : { clear: true }),
  }));

const DETAIL = "revit.detail.parameter-values";

export const planParameterValues = Effect.fn("Product.planParameterValues")(function* (
  target: Opening["target"],
  command: string,
  edits: RevitDetailParameterValues.Req.Request["edits"],
) {
  const { body } = yield* (yield* RevitRead).native(DETAIL, {
    request: { edits, expectedDocumentKey: target.key },
    target,
    via: command,
  });
  const read = yield* productDecode(nativeResponseSchema(DETAIL), body, "sheet.plan-invalid");
  if (!read.dryRun || (read.documentKey != null && read.documentKey !== target.key))
    return yield* productRefusal(
      "Parameter plan did not confirm the selected document.",
      "document.stale",
    );
  if (read.results.length !== edits.length)
    return yield* productRefusal(
      `Parameter plan returned ${read.results.length} result(s) for ${edits.length} edit(s).`,
      "sheet.plan-invalid",
      502,
    );
  const before = [];
  for (const [i, edit] of edits.entries()) {
    const { index, ok, current, error } = read.results[i]!;
    const expected = edit.expected;
    const label = `${edit.parameterName ?? expected?.parameterName ?? edit.parameterId} on ${edit.uniqueId}`;
    if (!ok)
      return yield* productRefusal(
        `${label}: ${error ?? "Revit refused this edit."}`,
        "sheet.plan-refused",
      );
    if (index !== i || !current)
      return yield* productRefusal(
        `Parameter plan omitted current value for edit #${i}.`,
        "sheet.plan-invalid",
        502,
      );
    if (
      current.isReadOnly ||
      (current.documentKey != null && current.documentKey !== target.key) ||
      (expected &&
        ((expected.documentKey != null && expected.documentKey !== target.key) ||
          current.uniqueId !== expected.uniqueId ||
          current.parameterId !== expected.parameterId ||
          current.scope !== expected.scope ||
          current.storageType !== expected.storageType ||
          current.hasValue !== expected.hasValue ||
          current.rawValue !== expected.rawValue ||
          (expected.identity && current.identity?.key !== expected.identity.key)))
    )
      return yield* productRefusal(
        `${label}: The written value changed or the owner no longer exists.`,
        "preview.stale",
      );
    before.push(
      expected?.displayUnit?.typeId &&
        expected.displayUnit.typeId === edit.unit &&
        expected.displayValue != null
        ? { ...current, displayValue: expected.displayValue, displayUnit: expected.displayUnit }
        : current,
    );
  }
  return { before, types: read.types };
});

export const putBackWrite = <D, V extends WrittenCell>({
  contract,
  work,
  mark,
  cellsOf,
  restore,
}: {
  readonly contract: WriteArgs<D>[0];
  readonly work: WriteArgs<D>[1] & { readonly route: PutBackRoute };
  readonly mark: WriteArgs<D>[2];
  readonly cellsOf: CellsOf<ActionReceipt, V>;
  readonly restore?: {
    readonly send: (
      request: Prepared<V>["request"],
      opening: Opening,
      step: StepRunner,
      cells: RetirementCellSpec[],
    ) => Effect.Effect<StepDispatched, Refused>;
    readonly settled: (opening: Opening) => Effect.Effect<unknown>;
  };
}) =>
  productWorkWrite<D, Prepared<V>>(
    contract,
    { ...work, consumes: ["putBack"] },
    mark,
    Effect.fn("Product.bindPutBack")(function* (ctx) {
      const asked = yield* productDecode(putBackInput, ctx.authored);
      if (asked.values.length > MOST_AT_ONCE)
        return yield* productRefusal(
          `Revit takes at most ${MOST_AT_ONCE} values at once, and this puts back ${asked.values.length}. Choose fewer.`,
          `${work.route}.put-back-too-many`,
        );
      const receipts = yield* ctx.readReceipts({ document: ctx.act.key });
      const values = yield* takeWritten(work.route, receipts, cellsOf, asked.values);
      const evidence = yield* planParameterValues(ctx.target, contract.key, restoreEdits(values));
      return { request: { values }, evidence, staged: ctx.bindEdit(["putBack"], "put-back") };
    }),
    restore &&
      (({ request, staged }, opening, step) =>
        Effect.gen(function* () {
          const answer = yield* restore.send(request, opening, step, staged);
          const value = yield* stepResult(answer);
          yield* restore.settled(opening);
          return { value };
        })),
  );

const APPLY = "revit.apply.parameter-values";
const CELLS = "schedule.cells.apply";

export const writtenCells = (commands: {
  readonly write: string;
  readonly putBack: string;
}): CellsOf<ActionReceipt, WrittenCell> =>
  function* ({ key, result }, receipt) {
    const putBack = receipt.key === commands.putBack;
    if (!putBack && receipt.key !== commands.write) return;
    const values = key === APPLY && nativeResponseSchema(APPLY).safeParse(result).data;
    const cells = key === CELLS && nativeResponseSchema(CELLS).safeParse(result).data;
    const results = values
      ? values.results
      : cells
        ? cells.results.flatMap(({ parameterResults }) => parameterResults)
        : [];
    for (const { ok, current: was, kept: wrote, canPutBack } of results) {
      if (!ok || !was) continue;
      if (!wrote) yield { act: "unread", value: { wrote: was } };
      else if (putBack) yield { act: "put-back", value: { wrote: was }, answer: { putBack: true } };
      else yield { act: "write", value: { was, wrote }, canPutBack };
    }
  };

export const putBackParameterValues =
  (transactionName: string) =>
  (
    { values }: Prepared<WrittenCell>["request"],
    { sessionId, act }: Pick<Opening, "sessionId" | "act">,
    step: StepRunner,
    cells: RetirementCellSpec[],
  ): Effect.Effect<StepDispatched, Refused> =>
    Effect.gen(function* () {
      const edits = restoreEdits(values);
      const body = { edits, transactionName, expectedDocumentKey: act.key };
      const sent = yield* step.native({ key: APPLY, body, sessionId, target: act, cells });
      if (sent.outcome.kind !== "succeeded") return sent;
      const schema = nativeResponseSchema(APPLY);
      const { results, dryRun, documentKey } = yield* productDecode(
        schema,
        sent.outcome.result,
        "native.result",
      );
      if (dryRun || (documentKey != null && documentKey !== act.key))
        return yield* productRefusal("Revit did not confirm the write document.", "document.stale");
      const states = parameterVerdicts(body, sent.outcome.result);
      const answers = values.map((value, index) => {
        const result = results[index];
        const ok = states[index] === "committed";
        const { error, current, kept } = result ?? {};
        const now = (ok ? kept : current) ?? null;
        return { ...value, putBack: ok, reason: error ?? null, current: now };
      });
      const notes = results.slice(values.length).flatMap(({ error }) => error ?? []);
      return { ...sent, outcome: { ...sent.outcome, result: { values: answers, notes } } };
    });
