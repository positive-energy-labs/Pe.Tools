import { appendStateLine, scanLines, stateLog, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import type { SendSink } from "./diagnostic.ts";

const payerRecord = z.looseObject({
  event: z.literal("send"),
  phase: z.enum(["attempt", "outcome"]),
});

export const payerRecordsKind = stateLog<z.infer<typeof payerRecord>, [month: string]>({
  place: () => "Engine payer records",
  segments: (month: string) => [
    `payer-records-${z.iso.date().parse(`${month}-01`).slice(0, 7)}.jsonl`,
  ],
  schema: payerRecord,
});

export function payerRecordSink(machine: StateRoot): SendSink {
  return (line, at) => {
    const { path } = payerRecordsKind.in(machine, new Date(at).toISOString().slice(0, 7));
    appendStateLine(path, line.slice("Pea ".length));
  };
}

export const readPayerRecords = (machine: StateRoot, month: string) =>
  scanLines(payerRecordsKind.in(machine, month));
