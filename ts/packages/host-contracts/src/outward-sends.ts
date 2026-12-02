import { z } from "zod";
import { appendLine, readLines, stateLog, type StateRoot } from "./kinds.ts";

const sendSchema = z.strictObject({
  id: z.string(),
  service: z.literal("LlamaCloud"),
  file: z.string(),
  pages: z.string(),
  at: z.iso.datetime(),
});
export type OutwardSend = z.infer<typeof sendSchema>;

export const outwardSendsKind = stateLog({
  place: () => "Outward sends",
  segments: () => ["outward-sends.jsonl"],
  schema: sendSchema,
});

export function readOutwardSends(machine: StateRoot): OutwardSend[] {
  const read = readLines(outwardSendsKind.in(machine));
  return read.kind === "ok" ? read.values : [];
}

export function recordOutwardSend(machine: StateRoot, send: Omit<OutwardSend, "at">): void {
  try {
    const file = outwardSendsKind.in(machine);
    if (readOutwardSends(machine).some(({ id }) => id === send.id)) return;
    appendLine(file, { ...send, at: new Date().toISOString() });
  } catch (error) {
    console.warn("Could not record outward send", error);
  }
}
