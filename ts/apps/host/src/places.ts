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
import { readThroughSchema } from "./replies.ts";

/** Places format 2 holds field values (ADR 0063 rule 1). */
const PLACES_FORMAT = 2;
// Not strict, by the no-compatibility ruling: the delivered and read marks earlier builds kept in
// this file are dropped unread, and the person's saved tabs beside them load as they were.
const storedSchema = z.object({
  ...placesFileSchema.shape,
  format: z.literal(PLACES_FORMAT),
  selected: z.string().nullable(),
  lineage: z.record(z.string(), z.int().nonnegative()),
  lineageThrough: z.record(z.string(), z.int().nonnegative()),
  saveAs: z.array(documentLineageEventSchema),
});
const emptyPlaces = (): z.infer<typeof storedSchema> => ({
  format: PLACES_FORMAT,
  places: [],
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
/** What the person has read: Register rows by revision, and each chat's highest read run. */
const noticesSchema = z.strictObject({
  seen: z.record(z.string(), z.int().nonnegative()),
  replies: readThroughSchema,
});
type Notices = z.infer<typeof noticesSchema>;
export const noticesKind = stateKind({
  place: () => "Read replies",
  schema: noticesSchema,
  segments: () => ["notices.json"],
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
  const notices = noticesKind.in(root);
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

  // Read state is read from disk once, here; after that memory is its one owner and the file only
  // follows it. A write that fails is never worth stopping the host for: it warns once and the
  // latest state is written again on the next reload or commit, and the file is never read back.
  let held: Notices = stateValue(read(notices)) ?? { seen: {}, replies: {} };
  let unsaved = false;
  let warned = false;
  const save = () => {
    try {
      updateState(notices, () => held);
      unsaved = warned = false;
    } catch (error) {
      unsaved = true;
      if (!warned) console.warn("Read replies are kept in memory until they can be saved", error);
      warned = true;
    }
  };
  const unpack = (stored = emptyPlaces()) => {
    const { places, format: _format, ...state } = normalized(stored);
    return { ...state, places: { places }, ...held };
  };
  type Shared = Parameters<typeof createShellState>[0]["initial"];
  const placesOf = ({ seen: _seen, replies: _replies, ...state }: Shared) => state;
  const noticesOf = ({ seen, replies }: Shared): Notices => ({ seen, replies });
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: unpack(),
    load: () => {
      if (unsaved) save();
      return unpack(stateValue(read(file)));
    },
    persist: (state, previous) => {
      if (!isDeepStrictEqual(placesOf(state), placesOf(previous)))
        updateState(file, (stored): z.infer<typeof placesKind.schema> => {
          if (!isDeepStrictEqual(placesOf(unpack(stored)), placesOf(previous)))
            throw new StateUnavailable(
              file.path,
              Error("Saved tabs changed since the last reading"),
            );
          return {
            format: PLACES_FORMAT,
            ...state.places,
            selected: state.selected,
            lineage: state.lineage,
            lineageThrough: state.lineageThrough ?? {},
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
