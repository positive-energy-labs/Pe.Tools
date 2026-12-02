import {
  documentLineageEventSchema,
  matchesPlaceDeclaration,
  placesFileSchema,
  placePolicy,
  routeOf,
} from "@pe/agent-contracts";
import { read, stateKind, writeState, type StateRoot } from "@pe/host-contracts/kinds";
import { z } from "zod";
import { createShellState } from "./shell-state.ts";
import type { AdmittedRoutes } from "@pe/agent-contracts";

/** The stored shape. `format` 2 holds field values (ADR 0063 rule 1); a file of any other format
 *  is set aside whole and Places start empty: no migration. */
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
export const placesKind = stateKind({
  place: () => "Places",
  schema: storedSchema,
  segments: () => ["places.json"],
});
const incarnationKind = stateKind({
  place: () => "Shell reading order",
  schema: z.int().nonnegative(),
  segments: () => ["shell-incarnation.json"],
});

function prunePlaces(
  places: readonly import("@pe/agent-contracts").Place[],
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
  const saved = read(file);
  const stamp = incarnationKind.in(root);
  const previous = read(stamp);
  const incarnation = Math.max(Date.now(), previous.kind === "ok" ? previous.value + 1 : 1);
  // The ordered reading basis survives host starts. The open identity is a separate in-memory UUID.
  if (previous.kind !== "kept") {
    try {
      writeState(stamp, JSON.stringify(incarnation));
    } catch {
      console.warn("Could not save the shell reading order.");
    }
  }
  // Only the current Places format is accepted, with no migrations. An undecodable file starts with empty Places tabs and leaves Work untouched.
  const {
    places,
    format: _format,
    ...state
  } = saved.kind === "ok"
    ? saved.value
    : {
        format: PLACES_FORMAT,
        places: [],
        delivered: {},
        seen: {},
        selected: null,
        lineage: {},
        lineageThrough: {},
        saveAs: [],
      };
  const current = prunePlaces(places, admittedRoutes, complete);
  const persist = (
    state: Parameters<NonNullable<Parameters<typeof createShellState>[0]["persist"]>>[0],
  ) =>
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
  if (current.length !== places.length) {
    try {
      persist({ ...state, places: { places: current } });
    } catch (error) {
      // Startup uses the filtered rows. Ordinary acts still need a successful, atomic save.
      console.warn(
        "Could not clean up saved Places",
        error instanceof Error ? error.name : "write failed",
      );
    }
  }
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: { ...state, places: { places: current } },
    persist,
  });
}
