import {
  documentLineageEventSchema,
  matchesPlaceDeclaration,
  placesFileSchema,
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
  const declarations = admittedRoutes?.() ?? [];
  const current = places.filter((place) =>
    matchesPlaceDeclaration(
      place,
      declarations.find(({ key }) => key === place.route),
    ),
  );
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
  if (current.length !== places.length) persist({ ...state, places: { places: current } });
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: { ...state, places: { places: current } },
    persist,
  });
}
