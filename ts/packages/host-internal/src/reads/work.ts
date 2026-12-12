import { z } from "zod";
import { documentKeySchema, executionTargetSchema, workKeySchema } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { leaf, read } from "./door.ts";

export const WORK_SCOPE_LEAF_NAME = "work-scope" as const;
const targetSchema = z.union([documentKeySchema, executionTargetSchema]);
export const workBinding = leaf(
  WORK_SCOPE_LEAF_NAME,
  z.object({ route: z.string(), target: targetSchema.optional() }),
  // Null without a document: document Work has no other binding.
  workKeySchema.nullable(),
  // A document's binding moves with that document (open, close, move).
  ({ target }) =>
    typeof target === "string"
      ? [feedDep.document(target)]
      : target?.kind === "document"
        ? [feedDep.document(target.key)]
        : [feedDep.machine],
  false,
);
/** The contract is supplied once by the Work owner; routes never decode Work envelopes. */
export const workRead = <T>(owner: string, schema: z.ZodType<T>) => {
  const output = z.object({ doc: schema, revision: z.number() }).nullable();
  return read(`input.work.${owner}`, {
    input: workKeySchema,
    output,
    async run(ctx, scope) {
      return output.parse(await ctx.work(owner, scope));
    },
  });
};
