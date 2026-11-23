import { documentLineageEventSchema, placesFileSchema } from "@pe/agent-contracts";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import { noticeDispositionSchema } from "../../../packages/agent-contracts/src/shell-state.ts";
import { hostState } from "./host-ownership.ts";
import { createShellState } from "./shell-state.ts";

const storedSchema = placesFileSchema.extend({
  disposition: z.record(z.string(), noticeDispositionSchema).default({}),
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
  const { disposition, selected, lineage, lineageThrough, saveAs, fieldOrder, ...places } =
    saved.kind === "ok" ? saved.value : storedSchema.parse({ places: [] });
  return createShellState({
    incarnation,
    initial: { places, disposition, selected, lineage, lineageThrough, saveAs, fieldOrder },
    persist: (state) =>
      writeState(
        file,
        JSON.stringify({
          ...state.places,
          disposition: state.disposition,
          selected: state.selected,
          lineage: state.lineage,
          lineageThrough: state.lineageThrough,
          saveAs: state.saveAs,
          fieldOrder: state.fieldOrder,
        }),
      ),
    now: Date.now,
  });
}
