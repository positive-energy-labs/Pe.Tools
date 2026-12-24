import { product } from "@pe/ducts-contract/product/fans";
import { RECEIPTS_STAY, writtenValues } from "@pe/ducts-domain/put-back";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { defineCommand } from "@pe/host-core";
import type { CommandBody } from "@pe/host-internal/product";
import { openProductDocument, productRefusal, stepResult } from "@pe/host-internal/product-command";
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

export const putBackFans: CommandBody<DuctActionDependencies> = (deps) =>
  defineCommand(
    { key: "fans.put-back", input: product.tool.commands["fans.put-back"].input },
    {
      bind: Effect.fn("Fans.bindPutBack")(function* ({ values: asked }, ctx) {
        const opening = yield* openProductDocument(ctx.target);
        const receipts = yield* ctx.readReceipts({ document: opening.act.key });
        const written = writtenValues(receipts);
        const values = yield* Effect.forEach(asked, (want) => {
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
        return {
          prepared: { opening, values },
          target: opening.target,
          footprint: [{ kind: "document" as const, key: opening.act.key }],
          claims: [],
          consumes: [],
        };
      }),
      run: ({ opening, values }, step) =>
        Effect.gen(function* () {
          const answer = yield* stepResult(
            yield* step.native({
              key: "ducts.put-back",
              body: { values },
              sessionId: opening.sessionId,
              target: opening.act,
            }),
          );
          yield* invalidateDucts(deps)(opening);
          return { result: nativeResponseSchema("ducts.put-back").parse(answer) };
        }),
    },
  );
