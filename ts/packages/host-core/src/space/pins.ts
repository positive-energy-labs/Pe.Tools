import {
  type spacePinInputSchema,
  spaceSceneAnswerSchema,
  spacePinSchema,
  type spacePinReadSchema,
  subjectOf,
} from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { z } from "zod";
import { sha256Hex } from "../sha256.ts";
import { bytesCacheCodec, HEAVY_READ_KINDS } from "../cache/heavy-read-cache.ts";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb, BlobStore, type Sha256 } from "../ports.ts";
import { DesignSelectionResolver, OBSERVED } from "../selection/index.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import { readKv, SpaceObservations } from "./observations.ts";
import { isPsc1 } from "./replay.ts";

/** Cache observation ids are unique per kind. One observation can project many different scenes. */
export const spaceProjectionId = (observationId: string, scene: string) =>
  sha256Hex(JSON.stringify([observationId, scene]));
const ns = "space_pin";
const refuse = (message: string, status = 409) =>
  new Refused({ problem: "space.pin", status, message });
const unavailable = () => refuse("Pin storage unavailable", 503);
const placed = z.array(
  z.looseObject({
    placement: z.looseObject({ linkUniqueId: z.string().nullish() }),
    elements: z.array(z.looseObject({ subjectUniqueId: z.string() })),
  }),
);

/** Only the host binds a projection to the exact observation at publication. A digest alone cannot. */
export const saveSpacePin = Effect.fn("Space.pin")(function* (
  input: z.output<typeof spacePinInputSchema>,
) {
  const db = yield* AuthorityDb;
  const before = yield* db.fence.pipe(Effect.mapError(unavailable));
  if (!before.open) return yield* refuse(before.reason);
  const { basis, observationId, point, intent } = input.selection;
  const selected = yield* (yield* DesignSelectionResolver).evidence({
    document: basis.key,
    observationId,
    basis,
    selection: {
      target: point ? { kind: "point", id: point } : { kind: "live", basis },
      intent,
      origin: OBSERVED,
    },
  });
  if (selected.kind === "gap") return yield* refuse(selected.gap.reason);
  const found = yield* (yield* SpaceObservations).readVerifiedObservation(observationId);
  if (Option.isNone(found) || found.value.kind === "gap")
    return yield* refuse("Missing or corrupt observation");
  const { manifest, scene } = found.value;
  const ref = subjectOf(input.subject);
  const link = ref.placement?.links[0] ?? null;
  const source = manifest.sources.find((s) => s.placement.linkUniqueId === link);
  const sources = placed.safeParse(manifest.replay.sources);
  if (
    !source?.basis ||
    (ref.source && ref.source !== source.basis.key) ||
    (ref.placement && (ref.placement.host !== basis.key || ref.placement.links.length !== 1)) ||
    !sources.data?.some(
      (s) =>
        (s.placement.linkUniqueId ?? null) === link &&
        s.elements.some((e) => e.subjectUniqueId === ref.key),
    )
  )
    return yield* refuse("Subject is absent from the selected placement");
  const coverage = spaceSceneAnswerSchema.shape.omissions.safeParse(manifest.replay.coverage);
  if (!coverage.success) return yield* refuse("Unreadable coverage");
  const omissions = new Map<string, (typeof input.omissions)[number]>();
  const missing: typeof input.omissions = manifest.sources
    .filter((s) => s.availability !== "loaded")
    .map(({ placement }) => ({ placement, reason: "source-unread", count: 1 }));
  for (const gap of [...missing, ...coverage.data, ...input.omissions]) {
    const { placement, reason, subjectUniqueId } = gap;
    if (placement.hostDocumentKey !== basis.key || gap.count < 1)
      return yield* refuse("Invalid omission count or document");
    const key = JSON.stringify([placement.linkUniqueId, subjectUniqueId, reason]);
    if ((omissions.get(key)?.count ?? 0) < gap.count) omissions.set(key, gap);
  }
  const parsed = spacePinSchema.safeParse({
    ...input,
    omissions: [...omissions.values()],
    id: crypto.randomUUID(),
  });
  if (!parsed.success) return yield* refuse(parsed.error.message);
  const pin = parsed.data;
  if (manifest.scene?.sha256 === pin.scene) {
    if (!scene || !isPsc1(scene)) return yield* refuse("Missing or corrupt observed scene");
  } else {
    const cached = yield* (yield* HeavyReadCache).byId(
      HEAVY_READ_KINDS.spaceScene,
      spaceProjectionId(observationId, pin.scene),
      bytesCacheCodec,
    );
    if (
      Option.isNone(cached) ||
      cached.value.blob.sha256 !== pin.scene ||
      !isPsc1(cached.value.value)
    )
      return yield* refuse("No verified projection for this observation");
    const kept = yield* (yield* BlobStore)
      .put(cached.value.value, true)
      .pipe(Effect.mapError(unavailable));
    if (kept.sha256 !== pin.scene) return yield* refuse("Scene digest mismatch");
  }
  const after = yield* db.fence.pipe(Effect.mapError(unavailable));
  if (!after.open || after.discardedAt !== before.discardedAt)
    return yield* refuse("Authority changed during pinning");
  yield* db
    .tx("space.pin", (tx) => {
      tx.insert(historyKv)
        .values({ ns, key: pin.id, value: JSON.stringify(pin) })
        .returning({ key: historyKv.key })
        .all();
    })
    .pipe(Effect.mapError(unavailable));
  return pin;
});

/** Keep the saved answer inspectable even when an input can no longer be replayed. */
export const readSpacePin = Effect.fn("Space.readPin")(function* (id: string) {
  const row = yield* (yield* AuthorityDb)
    .read((db) => readKv(db, ns, id))
    .pipe(Effect.mapError(unavailable));
  if (!row) return yield* refuse("Pin not found", 404);
  const pin = yield* Effect.try({
    try: () => spacePinSchema.parse(JSON.parse(row)),
    catch: () => refuse("Corrupt pin", 500),
  });
  const store = yield* SpaceObservations;
  const { observationId } = pin.selection;
  const evidence = Option.getOrNull(yield* store.readVerifiedObservation(observationId));
  const gaps: z.output<typeof spacePinReadSchema>["gaps"] = [];
  if (!evidence) gaps.push({ role: "manifest", reason: "missing", sha256: observationId });
  else if (evidence.kind === "gap")
    for (const { role, sha256, reason } of evidence.gaps) gaps.push({ role, sha256, reason });
  if (evidence?.kind === "verified" && evidence.manifest.scene?.sha256 === pin.scene) {
    if (evidence.sceneGap)
      gaps.push({ role: "scene", sha256: pin.scene, reason: evidence.sceneGap.reason });
  } else {
    const scene = yield* store.readVerifiedBlob(pin.scene as Sha256);
    if (scene.kind !== "verified")
      gaps.push({ role: "scene", sha256: pin.scene, reason: scene.kind });
  }
  return { pin, gaps };
});
