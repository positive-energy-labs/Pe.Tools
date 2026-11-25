import { documentLineageEventSchema, placesFileSchema } from "@pe/agent-contracts";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import { hostState } from "./host-ownership.ts";
import { createShellState } from "./shell-state.ts";

const storedSchema = placesFileSchema.extend({
  // The required map defaults only when loading old files, so existing Places survive.
  delivered: z.record(z.string(), z.int().nonnegative()).default({}),
  seen: z.record(z.string(), z.int().nonnegative()).optional(),
  disposition: z
    .record(
      z.string(),
      z.object({
        kind: z.enum(["ack", "snooze"]),
        revision: z.int().nonnegative(),
      }),
    )
    .default({}),
  selected: z.string().nullable().default(null),
  lineage: z.record(z.string(), z.int().nonnegative()).default({}),
  lineageThrough: z.record(z.string(), z.int().nonnegative()).default({}),
  saveAs: z.array(documentLineageEventSchema).default([]),
  fieldOrder: z.record(z.string(), z.record(z.string(), z.int().nonnegative())).default({}),
});
export const placesKind = stateKind({
  place: () => "Places",
  schema: storedSchema,
  segments: () => ["places.json"],
});
const incarnationKind = stateKind({
  place: () => "Shell incarnation",
  schema: z.int().nonnegative(),
  segments: () => ["shell-incarnation.json"],
});

export function openShellState(root: StateRoot = hostState()) {
  const file = placesKind.in(root);
  const saved = read(file);
  const stamp = incarnationKind.in(root);
  const previous = read(stamp);
  const incarnation = Math.max(Date.now(), previous.kind === "ok" ? previous.value + 1 : 1);
  writeState(stamp, JSON.stringify(incarnation));
  const {
    delivered,
    seen,
    disposition,
    selected,
    lineage,
    lineageThrough,
    saveAs,
    fieldOrder,
    ...places
  } = saved.kind === "ok" ? saved.value : storedSchema.parse({ places: [] });
  return createShellState({
    incarnation,
    initial: {
      places,
      selected,
      lineage,
      lineageThrough,
      saveAs,
      fieldOrder,
      delivered,
      seen:
        seen ??
        Object.fromEntries(
          Object.entries(disposition)
            .filter(([, record]) => record.kind === "ack")
            .map(([id, record]) => [id, record.revision]),
        ),
    },
    persist: (state) =>
      writeState(
        file,
        JSON.stringify({
          ...state.places,
          delivered: state.delivered,
          seen: state.seen,
          selected: state.selected,
          lineage: state.lineage,
          lineageThrough: state.lineageThrough,
          saveAs: state.saveAs,
          fieldOrder: state.fieldOrder,
        }),
      ),
  });
}
