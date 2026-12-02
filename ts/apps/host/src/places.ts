import { documentLineageEventSchema, placesFileSchema, seenMarkSchema } from "@pe/agent-contracts";
import { isDeepStrictEqual } from "node:util";
import {
  read,
  stateValue,
  StateUnavailable,
  stateKind,
  updateState,
  type StateRoot,
} from "@pe/host-contracts/kinds";
import { z } from "zod";
import { createShellState } from "./shell-state.ts";
import type { AdmittedRoutes } from "@pe/agent-contracts";

/** Places format 2 holds field values (ADR 0063 rule 1). */
const PLACES_FORMAT = 2;
const storedSchema = placesFileSchema.extend({
  format: z.literal(PLACES_FORMAT),
  delivered: z.record(z.string(), z.int().nonnegative()),
  seen: z.record(z.string(), seenMarkSchema),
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
  const stamp = incarnationKind.in(root);
  let incarnation = Date.now();
  try {
    updateState(stamp, (previous) => (incarnation = Math.max(incarnation, (previous ?? 0) + 1)));
  } catch {
    // The in-memory clock still gives this boot an incarnation during a filesystem failure.
  }
  const unpack = ({ places, format: _format, ...state } = emptyPlaces()) => ({
    ...state,
    places: { places },
  });
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: unpack(),
    load: () => unpack(stateValue(read(file))),
    persist: (state, previous) => {
      updateState(file, (stored) => {
        if (!isDeepStrictEqual(unpack(stored), previous))
          throw new StateUnavailable(file.path, Error("Saved tabs changed since the last reading"));
        return {
          format: PLACES_FORMAT as typeof PLACES_FORMAT,
          ...state.places,
          delivered: state.delivered,
          seen: state.seen,
          selected: state.selected,
          lineage: state.lineage,
          lineageThrough: state.lineageThrough ?? {},
          saveAs: [...(state.saveAs ?? [])],
        };
      });
    },
  });
}
