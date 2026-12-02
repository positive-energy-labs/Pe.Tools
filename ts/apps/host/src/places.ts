import { documentLineageEventSchema, placesFileSchema } from "@pe/agent-contracts";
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
import { chatRepliesSchema } from "./replies.ts";
import type { AdmittedRoutes } from "@pe/agent-contracts";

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
  since: z.int().nonnegative(),
  seen: z.record(z.string(), z.int().nonnegative()),
  replies: z.record(z.string(), chatRepliesSchema),
});
type Notices = z.infer<typeof noticesSchema>;
export const noticesKind = stateKind({
  place: () => "Read replies",
  schema: noticesSchema,
  segments: () => ["notices.json"],
});
const incarnationKind = stateKind({
  place: () => "Shell incarnation",
  schema: z.int().nonnegative(),
  segments: () => ["shell-incarnation.json"],
});

export function openShellState(root: StateRoot, admittedRoutes?: AdmittedRoutes) {
  const file = placesKind.in(root);
  const notices = noticesKind.in(root);
  const stamp = incarnationKind.in(root);
  let incarnation = Date.now();
  try {
    updateState(stamp, (previous) => (incarnation = Math.max(incarnation, (previous ?? 0) + 1)));
  } catch {
    // The in-memory clock still gives this boot an incarnation during a filesystem failure.
  }
  // The first open on this machine records when replies began to be kept; none before it join.
  let fresh: Notices = { since: Date.now(), seen: {}, replies: {} };
  try {
    fresh = updateState(notices, (stored) => stored ?? fresh) ?? fresh;
  } catch {
    // The in-memory start still keeps this boot's replies during a filesystem failure.
  }
  const unpack = (
    { places, format: _format, ...state } = emptyPlaces(),
    { since, seen, replies }: Notices = stateValue(read(notices)) ?? fresh,
  ) => ({ ...state, places: { places }, since, seen, replies });
  type Shared = Parameters<typeof createShellState>[0]["initial"];
  const placesOf = ({ since: _since, seen: _seen, replies: _replies, ...state }: Shared) => state;
  const noticesOf = ({ since, seen, replies }: Shared): Notices => ({ since, seen, replies });
  return createShellState({
    incarnation,
    admittedRoutes,
    initial: unpack(undefined, fresh),
    load: () => unpack(stateValue(read(file))),
    persist: (state, previous) => {
      if (!isDeepStrictEqual(placesOf(state), placesOf(previous)))
        updateState(file, (stored) => {
          if (!isDeepStrictEqual(placesOf(unpack(stored, fresh)), placesOf(previous)))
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
        updateState(notices, (stored) => {
          if (stored && !isDeepStrictEqual(stored, noticesOf(previous)))
            throw new StateUnavailable(
              notices.path,
              Error("Read replies changed since the last reading"),
            );
          return noticesOf(state);
        });
    },
  });
}
