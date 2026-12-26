import { product } from "@pe/ducts-contract/product/fans";
import { fanStepCells, writtenValues } from "@pe/ducts-contract/fans/put-back";
import { defineCommand } from "@pe/host-core";
import type { CommandBody } from "@pe/host-internal/product";
import { openProductDocument } from "@pe/host-internal/product-command";
import { putBackWrite } from "@pe/host-internal/put-back";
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
    putBackWrite({
      contract: { key, ...product.tool.commands[key] },
      work: product.work,
      mark: deps.documentMark,
      cellsOf: fanStepCells,
      ...(key === "fans.put-back" && {
        restore: {
          send: (body, opening, step, cells) =>
            step.native({
              key: "ducts.put-back",
              cells,
              body,
              sessionId: opening.sessionId,
              target: opening.act,
            }),
          settled: invalidateDucts(deps),
        },
      }),
    });
