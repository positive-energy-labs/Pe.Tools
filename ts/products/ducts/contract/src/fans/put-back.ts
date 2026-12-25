import type { ActionReceipt } from "@pe/host-contracts/agent";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { DuctsApply, DuctsPutBack } from "@pe/host-contracts/generated";
import { latestWritten, type StepCell } from "@pe/host-contracts/put-back";
import { z } from "zod";

const value = z
  .unknown()
  .transform((one) => nativeRequestSchema("ducts.put-back").parse({ values: [one] }).values[0]!);
export const writtenFanValueSchema = z.object({ receipt: z.string(), at: z.string(), value });
export type WrittenFanValue = z.output<typeof writtenFanValueSchema>;

export const writtenFanValuesSchema = z.object({ values: z.array(writtenFanValueSchema) });

type Write = DuctsApply.Res.Response["writes"][number];
type Target = WrittenFanValue["value"]["wrote"];

const targetKey = (target: Pick<Target, "uniqueId" | "parameterId">) =>
  `${target.uniqueId}:${target.parameterId}`;

export function* fanStepCells({
  key,
  input,
  result,
}: {
  readonly key: string;
  readonly input: unknown;
  readonly result: unknown;
}): Iterable<StepCell<WrittenFanValue["value"]>> {
  if (key === "ducts.put-back") {
    const asked = nativeRequestSchema(key).safeParse(input).data?.values ?? [];
    const got = nativeResponseSchema(key).safeParse(result).data?.values ?? [];
    for (const [index, value] of asked.entries())
      yield { act: "put-back", value, answer: got[index] };
  }
  if (key === "ducts.apply")
    for (const { kind, changes } of nativeResponseSchema(key).safeParse(result).data?.writes ?? [])
      for (const { was, wrote } of changes ?? [])
        if (was && wrote) yield { act: "write", value: { kind, was, wrote } };
}

export const writtenValues = (newestFirst: readonly ActionReceipt[]): WrittenFanValue[] =>
  latestWritten(newestFirst, fanStepCells);

const OTHER_WRITES: Readonly<Record<string, string>> = {
  fitting: "stored loss results",
  component: "stored loss results",
  terminal: "drops written on a connector",
  "store-rule": "rule tables",
  slot: "parameter choices",
};

export function putBackLimits(writes: readonly Write[]): string | null {
  const back = new Set<string>();
  const stays = new Set<string>();
  for (const { kind, outcome, changes } of writes) {
    if (outcome !== "planned") continue;
    const was = changes?.find((change) => change.was)?.was;
    if (was?.hasValue) back.add(targetKey(was));
    else if (was) stays.add("parameters that were empty");
    else if (OTHER_WRITES[kind]) stays.add(OTHER_WRITES[kind]);
  }
  const said = [
    back.size &&
      `You can put back ${back.size} parameter value${back.size === 1 ? "" : "s"} later.`,
    stays.size && `Pe cannot put back: ${[...stays].join(", ")}.`,
  ].filter(Boolean);
  return said.length ? said.join(" ") : null;
}

const shown = (target: Target) => target.displayValue ?? target.rawValue ?? "unset";

export function putBackWords(
  { was, wrote }: WrittenFanValue["value"],
  { putBack, reason, current }: DuctsPutBack.Res.Response["values"][number],
): string {
  if (putBack) return `Put back to ${shown(was)}.`;
  if (!current || (current.hasValue === wrote.hasValue && current.rawValue === wrote.rawValue))
    return `Not put back: ${reason ?? "Revit did not say why"}`;
  const same = shown(current) === shown(wrote) ? " They differ past the digits shown." : "";
  return `Not put back. Pe wrote ${shown(wrote)}; Revit now has ${shown(current)}.${same} Nothing was written.`;
}
