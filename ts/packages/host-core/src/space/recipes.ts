/**
 * Durable picture recipes and the one picture materializer (scene seam Slice 4,
 * `own-fable-projected-picture-dead-digest`).
 *
 * A projected picture's PSC1 bytes are disposable (`HeavyReadCache`), while an answer naming its
 * digest is kept durably (History's saved answer, a caller's own record). So before a picture answer
 * is given, its recipe is kept in authority: the exact captures in replay order, the question, and
 * the digest and length it drew. `materializePicture` is the only way a projected digest becomes
 * bytes: the disposable copy while it lasts, else the recipe re-drawn from its own captures (no new
 * selection, no Revit), served only when it draws that exact digest again. Anything else is missing,
 * never other bytes and never a digest that answers but cannot be fetched.
 *
 * Portable: no Node module.
 */
import { canonicalRouteInput, spaceSceneAnswerSchema } from "@pe/host-contracts/agent";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { and, eq, gt, lt } from "drizzle-orm";
import { Effect, Option } from "effect";
import { z } from "zod";
import {
  HEAVY_READ_KINDS,
  bytesCacheCodec,
  cacheKey,
  jsonCacheCodec,
} from "../cache/heavy-read-cache.ts";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb } from "../ports.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import type { SelectionLabel } from "../selection/schema.ts";
import type { EvidenceGap, EvidenceSet } from "../selection/resolver.ts";
import { SpaceObservations, type SpaceObservationRecord } from "./observations.ts";

const NS_RECIPE = "space_picture_recipe";

type Question = OpRequestOf<"space.query">["question"];
type SpaceAnswer = OpResponseOf<"space.query">;
type PictureAnswer = NonNullable<Extract<SpaceAnswer, { kind: "scene" }>["answer"]>;
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const recipeSchema = z.strictObject({
  digest: sha256Schema,
  alternative: z
    .strictObject({
      id: z.uuid(),
      revision: z.int().nonnegative(),
      proposalsSha256: sha256Schema.nullable(),
    })
    .nullable(),
  byteLength: z.int().positive(),
  /** The evidence set exactly as it was replayed (resolver order, newest first). */
  contributingObservationIds: z.array(sha256Schema).min(1),
  /** Pe.Space validates the rest of the question when it re-draws it. */
  question: z.custom<Question>(
    (raw) => z.looseObject({ kind: z.literal("scene") }).safeParse(raw).success,
  ),
  ruleVersion: z.string().nullable(),
  /** The PSC1 format the bytes were encoded in. */
  codecVersion: z.string().min(1),
  omissions: spaceSceneAnswerSchema.shape.omissions,
  provenance: z.unknown(),
});

/** The disposable cache key of PSC1 picture bytes, by their own digest. */
export const spaceSceneCacheKey = (sha256: string) =>
  cacheKey(HEAVY_READ_KINDS.spaceScene, "scene", sha256);

/** Cache ids are unique per kind: an evidence set (IDs in replay order) projects many scenes. */
export const spaceProjectionId = (
  observationIds: ReadonlyArray<string>,
  scene: string,
  alternative: SelectionLabel["alternative"] = null,
) => sha256Hex(canonicalRouteInput([observationIds, scene, alternative]));

/** A projection's public answer (receipt and its own omissions), retained beside its bytes. */
export type SpaceProjection = z.output<typeof spaceSceneAnswerSchema>;
export const spaceProjectionCodec = jsonCacheCodec((raw) => spaceSceneAnswerSchema.parse(raw));
export const projectionKey = (id: string) =>
  cacheKey(HEAVY_READ_KINDS.spaceProjection, "projection", id);

/** The retained public answer of one projection, or none once evicted. */
export const readSpaceProjection = Effect.fn("Space.readProjection")(function* (id: string) {
  return yield* (yield* HeavyReadCache).byId(
    HEAVY_READ_KINDS.spaceProjection,
    id,
    spaceProjectionCodec,
  );
});

const unavailable = (message: string) => () =>
  new Refused({ problem: "space.unavailable", status: 503, message });

/**
 * Keep an answered picture's recipe durably, then give the answer: a recipe that cannot be kept
 * refuses it. One row per (digest, evidence, question); a recipe never changes.
 */
export const withRecipe = Effect.fn("Space.withRecipe")(function* (
  question: Question,
  records: EvidenceSet,
  result: SpaceAnswer,
) {
  if (result.kind !== "scene" || !result.answer) return result;
  const { artifact, omissions } = result.answer;
  const parsed = recipeSchema.safeParse({
    digest: artifact.id,
    alternative: result.selection.alternative,
    byteLength: artifact.bytes,
    contributingObservationIds: records.map((r) => r.observationId),
    question,
    ruleVersion: result.provenance?.ruleVersion ?? null,
    codecVersion: artifact.scene.format,
    omissions,
    provenance: result.provenance,
  });
  if (!parsed.success)
    return yield* new Refused({
      problem: "space.runner-invalid",
      status: 502,
      message: `Projected picture has no keepable recipe: ${parsed.error.message}`,
    });
  const recipe = parsed.data;
  const key = `${recipe.digest}|${sha256Hex(
    canonicalRouteInput([recipe.contributingObservationIds, question, recipe.alternative]),
  )}`;
  yield* (yield* AuthorityDb)
    .tx("space.picture-recipe", (tx) =>
      tx
        .insert(historyKv)
        .values({ ns: NS_RECIPE, key, value: JSON.stringify(recipe) })
        .onConflictDoNothing()
        .returning({ key: historyKv.key })
        .all(),
    )
    .pipe(Effect.mapError(unavailable("The picture's recipe could not be kept")));
  return result;
});

/** Every readable recipe that drew `digest`; an unreadable row draws nothing. */
export const recipesOf = Effect.fn("Space.recipesOf")(function* (digest: string) {
  const rows = yield* (yield* AuthorityDb)
    .read((db) =>
      db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(
          and(
            eq(historyKv.ns, NS_RECIPE),
            gt(historyKv.key, `${digest}|`),
            lt(historyKv.key, `${digest}}`),
          ),
        )
        .all(),
    )
    .pipe(Effect.mapError(unavailable("Picture recipes could not be read")));
  return rows.flatMap((row) => {
    try {
      const parsed = recipeSchema.safeParse(JSON.parse(row.value));
      return parsed.success && parsed.data.digest === digest ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
});

/** The disposable bytes of `digest`, when still cached and verified as exactly those bytes. */
const cachedPicture = Effect.fn("Space.cachedPicture")(function* (digest: string) {
  const cached = yield* (yield* HeavyReadCache).get(spaceSceneCacheKey(digest), bytesCacheCodec);
  return Option.isSome(cached) && cached.value.blob.sha256 === digest
    ? Option.some(cached.value.value)
    : Option.none<Uint8Array>();
});

/**
 * Re-draw a recipe's question over exactly its captures: the digest it draws now (its bytes then in
 * the disposable cache), or null when the captures no longer answer.
 */
export type RedrawPicture<R> = (
  records: EvidenceSet,
  question: Question,
  alternative: SelectionLabel["alternative"],
) => Effect.Effect<string | null, Refused, R>;

/**
 * The one materializer of a projected picture: cached bytes, else a recipe re-drawn to the exact
 * digest and length (the cache re-warmed by the re-draw). None when no recipe re-draws it: a missing
 * or corrupt capture, or a re-draw that draws anything else.
 */
export const materializePicture = <R>(digest: string, redraw: RedrawPicture<R>) =>
  Effect.gen(function* () {
    const cached = yield* cachedPicture(digest);
    if (Option.isSome(cached)) return cached;
    const observations = yield* SpaceObservations;
    for (const recipe of yield* recipesOf(digest)) {
      const records: SpaceObservationRecord[] = [];
      for (const id of recipe.contributingObservationIds) {
        const record = yield* observations.getById(id);
        if (Option.isSome(record)) records.push(record.value);
      }
      const [first, ...rest] = records;
      if (!first || records.length !== recipe.contributingObservationIds.length) continue;
      if ((yield* redraw([first, ...rest], recipe.question, recipe.alternative)) !== digest)
        continue;
      const drawn = yield* cachedPicture(digest);
      if (Option.isSome(drawn) && drawn.value.byteLength === recipe.byteLength) return drawn;
    }
    return Option.none<Uint8Array>();
  }).pipe(Effect.withSpan("Space.materializePicture"));

/** A saved picture's gap once its exact bytes can be neither served nor re-drawn; else null. */
export const missingPicture = <R>(answer: PictureAnswer | null, redraw: RedrawPicture<R>) =>
  answer === null
    ? Effect.succeed(null)
    : Effect.map(materializePicture(answer.artifact.id, redraw), (bytes): EvidenceGap | null =>
        Option.isSome(bytes)
          ? null
          : {
              kind: "missing-picture",
              reason: `Picture ${answer.artifact.id} can no longer be drawn from its evidence.`,
            },
      );
