import { documentLineageEventSchema, placesFileSchema } from "@pe/agent-contracts";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import { createShellState } from "./shell-state.ts";
import type { AdmittedRoutes } from "@pe/agent-contracts";

/** Places format 2 holds field values (ADR 0063 rule 1). */
const PLACES_FORMAT = 2;
const storedSchema = placesFileSchema.extend({
  format: z.literal(PLACES_FORMAT),
  delivered: z.record(z.string(), z.int().nonnegative()),
  seen: z.record(z.string(), z.int().nonnegative()),
  selected: z.string().nullable(),
  lineage: z.record(z.string(), z.int().nonnegative()),
  lineageThrough: z.record(z.string(), z.int().nonnegative()),
  saveAs: z.array(documentLineageEventSchema),
});
const emptyPlaces = (): z.infer<typeof storedSchema> => ({
  format: PLACES_FORMAT,
  places: [],
  delivered: {},
  seen: {},
  selected: null,
  lineage: {},
  lineageThrough: {},
  saveAs: [],
});
export const placesKind = stateKind({
  place: () => "Places",
  schema: storedSchema,
  segments: () => ["places.json"],
  empty: emptyPlaces,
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
  try {
    if (previous.kind !== "unavailable") writeState(stamp, JSON.stringify(incarnation));
  } catch {
    // The in-memory clock still gives this boot an incarnation during a filesystem failure.
  }
  const { places, format: _format, ...state } = saved.kind === "ok" ? saved.value : emptyPlaces();
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: { ...state, places: { places } },
    persist: (state) => {
      if (saved.kind === "unavailable") throw saved.error;
      writeState(
        file,
        JSON.stringify({
          format: PLACES_FORMAT,
          ...state.places,
          delivered: state.delivered,
          seen: state.seen,
          selected: state.selected,
          lineage: state.lineage,
          lineageThrough: state.lineageThrough,
          saveAs: state.saveAs,
        }),
      );
    },
  });
}
