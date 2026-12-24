import { product } from "@pe/ducts-contract/product/fans";
import { RECEIPTS_STAY, writtenValues } from "@pe/ducts-contract/fans/put-back";
import { putBackInput } from "@pe/ducts-contract/work-cells.neutral";
import { defineCommand } from "@pe/host-core";
import type { CommandBody } from "@pe/host-internal/product";
import {
  openProductDocument,
  productDecode,
  productRefusal,
  productWorkWrite,
  stepResult,
} from "@pe/host-internal/product-command";
import { Effect } from "effect";
import { invalidateDucts, type DuctActionDependencies } from "../action-runtime.ts";

export const writtenFans: CommandBody<DuctActionDependencies> = () =>
  defineCommand(
    { key: "fans.written", input: product.tool.commands["fans.written"].input },
    {
      bind: Effect.fn("Fans.written")(function* (_, ctx) {
        const { target, act } = yield* openProductDocument(ctx.target);
        const prepared = writtenValues(yield* ctx.readReceipts({ document: act.key }));
        return { prepared, target, footprint: [], claims: [], consumes: [] };
      }),
      run: (values) => Effect.succeed({ result: { values } }),
    },
  );

export const putBackFans =
  (key: "fans.plan-put-back" | "fans.put-back"): CommandBody<DuctActionDependencies> =>
  (deps) =>
    productWorkWrite(
      { key, ...product.tool.commands[key] },
      product.work,
      deps.documentMark,
      Effect.fn("Fans.bindPutBack")(function* (ctx) {
        const asked = yield* productDecode(putBackInput, ctx.authored);
        const receipts = yield* ctx.readReceipts({ document: ctx.act.key });
        const written = writtenValues(receipts);
        const values = yield* Effect.forEach(asked.values, (want) => {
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
                      "That value was already put back or written again. Read fans.written again.",
                      "fans.put-back-superseded",
                    )
                  : productRefusal(
                      `This computer has no receipt ${want.receipt}. ${RECEIPTS_STAY}`,
                      "fans.receipt-elsewhere",
                    ),
              );
        });
        return { request: { values }, staged: ctx.bindEdit(["putBack"]) };
      }),
      key === "fans.plan-put-back"
        ? undefined
        : ({ request, staged }, opening, step) =>
            Effect.gen(function* () {
              const answer = yield* step.native({
                key: "ducts.put-back",
                body: request,
                sessionId: opening.sessionId,
                target: opening.act,
              });
              const value = yield* stepResult(answer);
              yield* invalidateDucts(deps)(opening);
              if (staged)
                yield* step.retire([staged], { kind: "op-attempt", stepId: answer.stepId });
              return { value };
            }),
    );
