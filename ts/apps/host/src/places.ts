import { documentLineageEventSchema, placesFileSchema } from "@pe/agent-contracts";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import { createShellState } from "./shell-state.ts";
import type { AdmittedRoutes } from "./shell-place-intent.ts";

const storedSchema = placesFileSchema.extend({
  delivered: z.record(z.string(), z.int().nonnegative()),
  seen: z.record(z.string(), z.int().nonnegative()),
  selected: z.string().nullable(),
  lineage: z.record(z.string(), z.int().nonnegative()),
  lineageThrough: z.record(z.string(), z.int().nonnegative()),
  saveAs: z.array(documentLineageEventSchema),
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
  // Only the current Places format is accepted, with no migrations (no-legacy ruling). An undecodable file starts with empty Places tabs and leaves Work untouched.
  const { places, ...state } =
    saved.kind === "ok"
      ? saved.value
      : {
          places: [],
          delivered: {},
          seen: {},
          selected: null,
          lineage: {},
          lineageThrough: {},
          saveAs: [],
        };
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: { ...state, places: { places } },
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
        }),
      ),
  });
}
