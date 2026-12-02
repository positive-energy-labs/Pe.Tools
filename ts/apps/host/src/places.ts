import {
  documentLineageEventSchema,
  matchesPlaceDeclaration,
  placesFileSchema,
  placePolicy,
  routeOf,
  type AdmittedRoutes,
  type Place,
} from "@pe/agent-contracts";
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
  place: () => "Shell reading order",
  schema: z.int().nonnegative(),
  segments: () => ["shell-incarnation.json"],
});

function prunePlaces(
  places: readonly Place[],
  admittedRoutes: AdmittedRoutes | undefined,
  complete: boolean,
) {
  const declarations = admittedRoutes?.() ?? [];
  return places.filter((place, index) => {
    const declaration = declarations.find(({ key }) => key === place.route);
    if (!routeOf(place.route) && !declaration) return !complete;
    if (!matchesPlaceDeclaration(place, declaration)) return false;
    return (
      placePolicy(place.route) !== "singleton" ||
      !places
        .slice(index + 1)
        .some((later) => later.route === place.route && matchesPlaceDeclaration(later, declaration))
    );
  });
}

export function openShellState(
  root: StateRoot,
  admittedRoutes?: AdmittedRoutes,
  complete = admittedRoutes === undefined,
) {
  const file = placesKind.in(root);
  const stamp = incarnationKind.in(root);
  let incarnation = Date.now();
  try {
    updateState(stamp, (previous) => (incarnation = Math.max(incarnation, (previous ?? 0) + 1)));
  } catch {
    // The reading order is separate from the random in-memory open identity.
  }

  const normalized = (stored: z.infer<typeof storedSchema>) => {
    const places = prunePlaces(stored.places, admittedRoutes, complete);
    return places.length === stored.places.length ? stored : { ...stored, places };
  };

  try {
    updateState(file, (stored) => {
      if (!stored?.places.length) return undefined;
      return normalized(stored);
    });
  } catch {
    // Reads still project the valid rows when the file cannot be rewritten.
  }

  const unpack = (stored = emptyPlaces()) => {
    const { places, format: _format, ...state } = normalized(stored);
    return { ...state, places: { places } };
  };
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
