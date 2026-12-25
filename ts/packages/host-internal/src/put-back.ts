import {
  latestWritten,
  RECEIPTS_STAY,
  type CellsOf,
  type WrittenCell,
} from "@pe/host-contracts/put-back";
import { putBackInput } from "@pe/host-contracts/put-back-input";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { ActionReceipt } from "@pe/host-contracts/agent";
import type { Refused, RetirementCellSpec, StepDispatched, StepRunner } from "@pe/host-core";
import { Effect } from "effect";
import type { z } from "zod";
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
  readonly staged: RetirementCellSpec | undefined;
};
const MOST_AT_ONCE = 500;
type WriteArgs<D> = Parameters<typeof productWorkWrite<D, Prepared<unknown>>>;

export const takeWritten = <V extends WrittenCell>(
  product: string,
  receipts: readonly ActionReceipt[],
  cellsOf: CellsOf<ActionReceipt, V>,
  asked: z.output<typeof putBackInput>["values"],
): Effect.Effect<V[], Refused> => {
  const written = latestWritten(receipts, cellsOf);
  return Effect.forEach(asked, (want) => {
    const row = written.find(
      ({ receipt, value: { wrote } }) =>
        receipt === want.receipt &&
        wrote.uniqueId === want.uniqueId &&
        wrote.parameterId === want.parameterId,
    );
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

export const putBackWrite = <D, V extends WrittenCell>({
  contract,
  work,
  mark,
  cellsOf,
  restore,
}: {
  readonly contract: WriteArgs<D>[0];
  readonly work: WriteArgs<D>[1];
  readonly mark: WriteArgs<D>[2];
  readonly cellsOf: CellsOf<ActionReceipt, V>;
  readonly restore?: {
    readonly send: (
      request: Prepared<V>["request"],
      opening: Opening,
      step: StepRunner,
    ) => Effect.Effect<StepDispatched, Refused>;
    readonly settled: (opening: Opening) => Effect.Effect<unknown>;
  };
}) =>
  productWorkWrite<D, Prepared<V>>(
    contract,
    work,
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
      return { request: { values }, staged: ctx.bindEdit(["putBack"]) };
    }),
    restore &&
      (({ request, staged }, opening, step) =>
        Effect.gen(function* () {
          const answer = yield* restore.send(request, opening, step);
          const value = yield* stepResult(answer);
          yield* restore.settled(opening);
          if (staged) yield* step.retire([staged], { kind: "op-attempt", stepId: answer.stepId });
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
      if (putBack) yield { act: "put-back", value: { wrote: was }, answer: { putBack: true } };
      else if (wrote) yield { act: "write", value: { was, wrote }, canPutBack };
      else yield { act: "unread", value: { wrote: was } };
    }
  };

export const putBackParameterValues =
  (transactionName: string) =>
  (
    { values }: Prepared<WrittenCell>["request"],
    { sessionId, act }: Pick<Opening, "sessionId" | "act">,
    step: StepRunner,
  ): Effect.Effect<StepDispatched, Refused> =>
    Effect.gen(function* () {
      const edits = values.map(({ was, wrote }) => ({
        elementId: wrote.elementId,
        uniqueId: wrote.uniqueId,
        parameterId: wrote.parameterId,
        expected: wrote,
        ...(was.hasValue || was.storageType === "String"
          ? { value: was.rawValue ?? "", rawInternal: true }
          : { clear: true }),
      }));
      const body = { edits, transactionName };
      const sent = yield* step.native({ key: APPLY, body, sessionId, target: act });
      if (sent.outcome.kind !== "succeeded") return sent;
      const schema = nativeResponseSchema(APPLY);
      const { results } = yield* productDecode(schema, sent.outcome.result, "native.result");
      const answers = values.map((value, index) => {
        const { ok = false, error, current, kept } = results[index] ?? {};
        const now = (ok ? kept : current) ?? null;
        return { ...value, putBack: ok, reason: error ?? null, current: now };
      });
      const notes = results.slice(values.length).flatMap(({ error }) => error ?? []);
      return { ...sent, outcome: { ...sent.outcome, result: { values: answers, notes } } };
    });
