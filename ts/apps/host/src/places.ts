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
import { chatRepliesSchema, mergeReplies } from "./replies.ts";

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
/** What the person has read: Register rows by revision, and each chat's replies (`replies.ts`). */
const noticesSchema = z.strictObject({
  seen: z.record(z.string(), z.int().nonnegative()),
  replies: z.record(z.string(), chatRepliesSchema),
});
type Notices = z.infer<typeof noticesSchema>;
const noNotices = (): Notices => ({ seen: {}, replies: {} });
/** Two writers' read state as one; reading only grows, so nothing read or unread is lost. */
const mergeNotices = (a: Notices, b: Notices): Notices => {
  const seen = { ...a.seen };
  for (const [key, revision] of Object.entries(b.seen))
    seen[key] = Math.max(seen[key] ?? revision, revision);
  return { seen, replies: mergeReplies(a.replies, b.replies) };
};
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

  // Read state is never worth stopping the host for. A write that fails keeps the state here,
  // warns once, and is merged into every reload and retried until it lands; another writer's state
  // is merged, never refused.
  let unsaved: Notices | undefined;
  let warned = false;
  const save = (next: Notices, base: Notices | undefined) => {
    try {
      updateState(notices, (stored) =>
        stored && !isDeepStrictEqual(stored, base) ? mergeNotices(stored, next) : next,
      );
      unsaved = undefined;
      warned = false;
    } catch (error) {
      unsaved = next;
      if (!warned) console.warn("Read replies are kept in memory until they can be saved", error);
      warned = true;
    }
  };
  const currentNotices = () => {
    const stored = stateValue(read(notices));
    if (!unsaved) return stored ?? noNotices();
    const merged = stored ? mergeNotices(stored, unsaved) : unsaved;
    save(merged, stored);
    return merged;
  };
  const unpack = (stored = emptyPlaces(), { seen, replies }: Notices = currentNotices()) => {
    const { places, format: _format, ...state } = normalized(stored);
    return { ...state, places: { places }, seen, replies };
  };
  type Shared = Parameters<typeof createShellState>[0]["initial"];
  const placesOf = ({ seen: _seen, replies: _replies, ...state }: Shared) => state;
  const noticesOf = ({ seen, replies }: Shared): Notices => ({ seen, replies });
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: unpack(),
    load: () => unpack(stateValue(read(file))),
    persist: (state, previous) => {
      if (!isDeepStrictEqual(placesOf(state), placesOf(previous)))
        updateState(file, (stored) => {
          if (!isDeepStrictEqual(placesOf(unpack(stored, noNotices())), placesOf(previous)))
            throw new StateUnavailable(
              file.path,
              Error("Saved tabs changed since the last reading"),
            );
          return {
            format: PLACES_FORMAT as typeof PLACES_FORMAT,
            ...state.places,
            selected: state.selected,
            lineage: state.lineage,
            lineageThrough: state.lineageThrough ?? {},
            saveAs: [...(state.saveAs ?? [])],
          };
        });
      if (!isDeepStrictEqual(noticesOf(state), noticesOf(previous)))
        save(noticesOf(state), noticesOf(previous));
    },
  });
}
