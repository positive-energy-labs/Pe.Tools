import { appendLine, readLines, stateLog } from "./kinds.ts";
import { outwardSendSchema, type OutwardSend } from "../outward-sends.ts";
import type { StateRoot } from "../storage-types.ts";

export const outwardSendsKind = stateLog({
  place: () => "Outward sends",
  segments: () => ["outward-sends.jsonl"],
  schema: outwardSendSchema,
});

export function readOutwardSends(machine: StateRoot): OutwardSend[] {
  const read = readLines(outwardSendsKind.in(machine));
  return read.kind === "ok" ? read.values : [];
}

export function recordOutwardSend(
  machine: StateRoot,
  send: Omit<OutwardSend, "at" | "payer"> & { payer: Exclude<OutwardSend["payer"], "unknown"> },
): void {
  appendLine(outwardSendsKind.in(machine), { ...send, at: new Date().toISOString() });
}
