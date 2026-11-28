import { documentLineageEventSchema, placesFileSchema } from "@pe/agent-contracts";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import { createShellState } from "./shell-state.ts";
import type { AdmittedRoutes } from "./shell-place-intent.ts";

const storedSchema = placesFileSchema.extend({
  fields: placesFileSchema.shape.fields.unwrap(),
  delivered: z.record(z.string(), z.int().nonnegative()),
  seen: z.record(z.string(), z.int().nonnegative()),
  selected: z.string().nullable(),
  lineage: z.record(z.string(), z.int().nonnegative()),
  lineageThrough: z.record(z.string(), z.int().nonnegative()),
  saveAs: z.array(documentLineageEventSchema),
  fieldOrder: z.record(z.string(), z.record(z.string(), z.int().nonnegative())),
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

export function openShellState(root: StateRoot, admittedRoutes?: AdmittedRoutes) {
  const file = placesKind.in(root);
  const saved = read(file);
  const stamp = incarnationKind.in(root);
  const previous = read(stamp);
  const incarnation = Math.max(Date.now(), previous.kind === "ok" ? previous.value + 1 : 1);
  // A stamp kept by the store uses the wall clock for this boot and skips the write.
  if (previous.kind !== "kept") writeState(stamp, JSON.stringify(incarnation));
  // Only the current Places format is accepted, with no migrations. An undecodable file starts with empty Places tabs and leaves Work untouched.
  const { places, fields, ...state } =
    saved.kind === "ok"
      ? saved.value
      : {
          places: [],
          fields: {},
          delivered: {},
          seen: {},
          selected: null,
          lineage: {},
          lineageThrough: {},
          saveAs: [],
          fieldOrder: {},
        };
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: { ...state, places: { places, fields } },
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
