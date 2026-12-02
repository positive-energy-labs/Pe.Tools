import { appendStateLine, stateLog, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import type { SendSink } from "./diagnostic.ts";

export const payerRecordsKind = stateLog({
  place: () => "Engine payer records",
  segments: () => ["payer-records.jsonl"],
  schema: z.looseObject({
    event: z.literal("send"),
    phase: z.enum(["attempt", "outcome"]),
  }),
});

export function payerRecordSink(machine: StateRoot): SendSink {
  const { path } = payerRecordsKind.in(machine);
  return (line) => {
    appendStateLine(path, line.slice("Pea ".length));
  };
}
