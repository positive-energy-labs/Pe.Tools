import { read, stateKind, stateValue, updateState } from "@pe/host-contracts/node/kinds";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { z } from "zod";
import { writeKvJson } from "./pe-db-kv.ts";

const switchesSchema = z.strictObject({
  podsOff: z.array(z.string()).default([]),
  jobsOff: z.array(z.string()).default([]),
  webhookTokens: z.record(z.string(), z.string().min(1)).default({}),
  runnerFor: z.array(z.enum(["project", "firm"])).default([]),
});
export type Switches = Readonly<z.infer<typeof switchesSchema>>;

const none = () => switchesSchema.parse({});
const switchesKind = stateKind({
  schema: switchesSchema,
  place: () => "What a person switched off or enrolled on this computer",
  segments: () => ["switches.json"],
  empty: none,
});

export const readSwitches = (machine: StateRoot): Switches =>
  stateValue(read(switchesKind.in(machine))) ?? none();

export const setSwitches = (machine: StateRoot, change: (now: Switches) => Partial<Switches>) => {
  const next = updateState(switchesKind.in(machine), (now = none()) => ({
    ...now,
    ...change(now),
  }));
  try {
    writeKvJson(machine, "switches", "default", next);
  } catch {}
};

export const switched = (off: readonly string[], key: string, on: boolean) => [
  ...off.filter((each) => each !== key),
  ...(on ? [] : [key]),
];
