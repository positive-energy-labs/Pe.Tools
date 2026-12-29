import { everyRefusalCode, refusalSchema } from "@pe/host-contracts/agent";
import { Schema } from "effect";
import { z } from "zod";

export type Refusal = z.infer<typeof refusalSchema>;

export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  message: Schema.String,
  status: Schema.Number,
  problem: Schema.Literals(everyRefusalCode),
  refusal: Schema.declare<Refusal>(
    (value): value is Refusal =>
      typeof value === "object" && value !== null && "code" in value && "reason" in value,
  ),
}) {
  constructor(refusal: Refusal) {
    super({
      message: `${refusal.code}: ${refusal.reason}`,
      status: 403,
      problem: refusal.code,
      refusal,
    });
  }
}
