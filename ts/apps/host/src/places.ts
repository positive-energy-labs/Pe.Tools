import {
  canonicalPlace,
  documentLineageEventSchema,
  placePolicy,
  placesFileSchema,
  routeOf,
  sameFields,
  type AdmittedRoutes,
  type Place,
  type RegisteredPlace,
} from "@pe/host-contracts/agent";
import { z } from "zod";

import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { isDeepStrictEqual } from "node:util";

import { readKvJson, updateKvJson, writeKvJson } from "./pe-db-kv.ts";
import { createShellState } from "./shell-state.ts";

export type PlacesFile = z.infer<typeof placesFileSchema>;

function matchesPlaceDeclaration(place: Place, registered?: RegisteredPlace) {
  const checked = canonicalPlace(
    place.route,
    place,
    registered,
    new Set(Object.keys(place.fields)),
  );
  return checked.ok && sameFields(place.fields, checked.fields);
}

const PLACES_FORMAT = 2 as const;
const SHELL_NS = "shell";
const storedSchema = z.object({
  ...placesFileSchema.shape,
  format: z.literal(PLACES_FORMAT),
  lineage: z.record(z.string(), z.int().nonnegative()),
  lineageThrough: z.record(z.string(), z.int().nonnegative()),
  saveAs: z.array(documentLineageEventSchema),
});
const emptyPlaces = (): z.infer<typeof storedSchema> => ({
  format: PLACES_FORMAT,
  places: [],
  lineage: {},
  lineageThrough: {},
  saveAs: [],
});
const noticesSchema = z.object({
  seen: z.record(z.string(), z.int().nonnegative()),
});
type Notices = z.infer<typeof noticesSchema>;
const incarnationSchema = z.int().nonnegative();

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
  let incarnation = Date.now();
  try {
    updateKvJson(
      root,
      SHELL_NS,
      "incarnation",
      incarnationSchema,
      (previous) => (incarnation = Math.max(incarnation, (previous ?? 0) + 1)),
    );
  } catch {}

  const normalized = (stored: z.infer<typeof storedSchema>) => {
    const places = prunePlaces(stored.places, admittedRoutes, complete);
    return places.length === stored.places.length ? stored : { ...stored, places };
  };

  try {
    updateKvJson(root, SHELL_NS, "places", storedSchema, (stored) => {
      if (!stored?.places.length) return undefined;
      return normalized(stored);
    });
  } catch {}

  let held: Notices = readKvJson(root, SHELL_NS, "notices", noticesSchema) ?? { seen: {} };
  let unsaved = false;
  let warned = false;
  const save = () => {
    try {
      writeKvJson(root, SHELL_NS, "notices", held, noticesSchema);
      unsaved = warned = false;
    } catch (error) {
      unsaved = true;
      if (!warned) console.warn("Read notices are kept in memory until they can be saved", error);
      warned = true;
    }
  };
  const unpack = (stored = emptyPlaces()) => {
    const { places, format: _format, ...state } = normalized(stored);
    return { ...state, places: { places }, ...held };
  };
  type Shared = Parameters<typeof createShellState>[0]["initial"];
  const placesOf = ({ seen: _seen, ...state }: Shared) => state;
  const noticesOf = ({ seen }: Shared): Notices => ({ seen });
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: unpack(),
    load: () => {
      if (unsaved) save();
      return unpack(readKvJson(root, SHELL_NS, "places", storedSchema));
    },
    persist: (state, previous) => {
      if (!isDeepStrictEqual(placesOf(state), placesOf(previous)))
        updateKvJson(root, SHELL_NS, "places", storedSchema, (stored) => {
          if (!isDeepStrictEqual(placesOf(unpack(stored)), placesOf(previous)))
            throw new StateUnavailable(
              root.state,
              Error("Saved tabs changed since the last reading"),
            );
          return {
            format: PLACES_FORMAT,
            ...state.places,
            lineage: { ...state.lineage },
            lineageThrough: { ...(state.lineageThrough ?? {}) },
            saveAs: [...(state.saveAs ?? [])],
          };
        });
      if (!isDeepStrictEqual(noticesOf(state), held)) {
        held = noticesOf(state);
        save();
      }
    },
  });
}
