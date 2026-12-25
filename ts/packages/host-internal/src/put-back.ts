import {
  latestWritten,
  RECEIPTS_STAY,
  type StepCell,
  type WrittenCell,
} from "@pe/host-contracts/put-back";
import { putBackInput } from "@pe/host-contracts/put-back-input";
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

type Step = Extract<ActionReceipt["steps"][number], { state: "succeeded" }>;
type Opening = Effect.Success<ReturnType<typeof openProductDocument>>;
type Prepared<V> = {
  readonly request: { readonly values: readonly V[] };
  readonly staged: RetirementCellSpec | undefined;
};
type WriteArgs<D> = Parameters<typeof productWorkWrite<D, Prepared<unknown>>>;

export const takeWritten = <V extends WrittenCell>(
  product: string,
  receipts: readonly ActionReceipt[],
  cellsOf: (step: Step) => Iterable<StepCell<V>>,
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
  readonly cellsOf: (step: Step) => Iterable<StepCell<V>>;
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
