import {
  documentLineageEventSchema,
  placePolicy,
  placesFileSchema,
  type Place,
} from "@pe/host-contracts/agent";
import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import type { CoreDb } from "@pe/host-core/ports";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { asc, eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { decodeJson, readPeDb, updateKvJson, writePeDb } from "./pe-db-kv.ts";
import { canonicalPlace, sameFields } from "./place-acts.ts";
import { createShellState } from "./shell-state.ts";

export type PlacesFile = z.infer<typeof placesFileSchema>;

const { documentLineage, notice, place } = peDbSchema;
const WATERMARK_ID = "shell:watermark";
const placeItem = placesFileSchema.shape.places.element;
const markSchema = z.object({
  lineage: z.record(z.string(), z.int().nonnegative()),
  lineageThrough: z.record(z.string(), z.int().nonnegative()),
  saveAs: z.array(documentLineageEventSchema),
});
const emptyMark = () =>
  ({ lineage: {}, lineageThrough: {}, saveAs: [] }) as z.infer<typeof markSchema>;

const prunePlaces = (places: readonly Place[]) => {
  const valid = places.filter((r) => {
    const c = canonicalPlace(r.route, r, new Set(Object.keys(r.fields)));
    return c.ok && sameFields(r.fields, c.fields);
  });
  return valid.filter(
    (r, i) =>
      placePolicy(r.route) !== "singleton" || valid.findLastIndex((x) => x.route === r.route) === i,
  );
};

const readPlaces = (db: CoreDb) => {
  const parsed = db
    .select()
    .from(place)
    .orderBy(asc(place.ord))
    .all()
    .flatMap((r) => {
      const p = decodeJson("place", r.id, r.payloadJson, placeItem);
      return p ? [p] : [];
    });
  const mark = db
    .select({ p: documentLineage.payloadJson })
    .from(documentLineage)
    .where(eq(documentLineage.lineageId, WATERMARK_ID))
    .get()?.p;
  return {
    places: prunePlaces(parsed),
    ...((mark && decodeJson("lineage", WATERMARK_ID, mark, markSchema)) || emptyMark()),
  };
};

export function openShellState(root: StateRoot) {
  let incarnation = Date.now();
  try {
    updateKvJson(
      root,
      "shell",
      "incarnation",
      z.int().nonnegative(),
      (p) => (incarnation = Math.max(incarnation, (p ?? 0) + 1)),
    );
  } catch {}
  let seen: Record<string, number> = {};
  try {
    seen = readPeDb(root, {}, (db) =>
      Object.fromEntries(
        db
          .select()
          .from(notice)
          .all()
          .map((r) => [r.id, r.revision]),
      ),
    );
  } catch {}
  let unsaved = false;
  let warned = false;
  const saveNotices = () => {
    try {
      writePeDb(root, "notice.save", (tx) => {
        tx.delete(notice).run();
        const rows = Object.entries(seen).map(([id, revision]) => ({ id, revision }));
        if (rows.length) tx.insert(notice).values(rows).run();
      });
      unsaved = warned = false;
    } catch (error) {
      unsaved = true;
      if (!warned) console.warn("Read notices are kept in memory until they can be saved", error);
      warned = true;
    }
  };
  const unpack = ({ places, ...mark }: ReturnType<typeof readPlaces>) => ({
    places: { places },
    ...mark,
    seen,
  });
  type Shared = Parameters<typeof createShellState>[0]["initial"];
  const placesOf = ({ seen: _seen, ...state }: Shared) => state;
  return createShellState({
    incarnation,
    initial: unpack({ places: [], ...emptyMark() }),
    load: () => {
      if (unsaved) saveNotices();
      return unpack(readPeDb(root, { places: [], ...emptyMark() }, readPlaces));
    },
    persist: (state, previous) => {
      if (!isDeepStrictEqual(placesOf(state), placesOf(previous)))
        writePeDb(root, "place.save", (tx) => {
          if (!isDeepStrictEqual(placesOf(unpack(readPlaces(tx))), placesOf(previous)))
            throw new StateUnavailable(
              root.state,
              Error("Saved tabs changed since the last reading"),
            );
          const now = Date.now();
          tx.delete(place).run();
          const rows = state.places.places.map((r, ord) => ({
            id: r.id,
            ord,
            documentKey: r.document,
            payloadJson: JSON.stringify(r),
          }));
          if (rows.length) tx.insert(place).values(rows).run();
          const mark = {
            lineage: { ...state.lineage },
            lineageThrough: { ...(state.lineageThrough ?? {}) },
            saveAs: [...(state.saveAs ?? [])],
          };
          const set = {
            landedMs: now,
            settledMs: now,
            kind: "watermark",
            payloadJson: JSON.stringify(mark),
          };
          tx.insert(documentLineage)
            .values({ lineageId: WATERMARK_ID, documentKey: null, ...set })
            .onConflictDoUpdate({ target: documentLineage.lineageId, set })
            .run();
        });
      if (!isDeepStrictEqual(state.seen, seen)) {
        seen = state.seen;
        saveNotices();
      }
    },
  });
}
