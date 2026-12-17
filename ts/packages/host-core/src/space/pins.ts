import {
  type spacePinInputSchema,
  type spacePinMeasurementSchema,
  spacePinSchema,
  type spacePinReadSchema,
  spaceSceneAnswerSchema,
  subjectOf,
} from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { z } from "zod";
import { bytesCacheCodec, HEAVY_READ_KINDS } from "../cache/heavy-read-cache.ts";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb, BlobStore, type Sha256 } from "../ports.ts";
import { DesignSelectionResolver, OBSERVED } from "../selection/index.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import { readKv, SpaceObservations } from "./observations.ts";
import {
  drawsFocus,
  isPsc1,
  querySpace,
  readPsc1Header,
  readSpaceProjection,
  spaceProjectionId,
} from "./replay.ts";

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
type Input = z.output<typeof spacePinInputSchema>;
type Gap = Input["omissions"][number];
type Measurement = z.output<typeof spacePinMeasurementSchema>;

/** C# `SweepAnswer` as far as a verdict needs it. */
const sweepAnswerSchema = z.looseObject({
  segments: z
    .array(
      z.looseObject({
        verdict: z.enum(["HIT", "NEAR", "UNKNOWN", "CLEAR"]),
        minGapFt: z.number().nullish(),
        nearest: z.unknown().nullish(),
      }),
    )
    .min(1),
});

/**
 * The verdict the host itself computes: a `clearance` replay of the pin's own path over the pinned
 * observation. Blocked when any segment meets or nears a surface or sits inside a closed solid,
 * unknown when any enclosure is unverified, clear only when every segment cleared. A gap (missing
 * coverage, unread source, no executor) refuses the pin rather than weakening the claim.
 */
const deriveVerdict = Effect.fn("Space.pinVerdict")(function* (
  input: Input,
  clearance: Record<string, unknown>,
) {
  const { basis, observationId } = input.selection;
  const question = { ...clearance, polyline: input.path };
  const result = yield* querySpace(
    { observationId, basis, question: { kind: "clearance", clearance: question } },
    null,
  );
  if (result.status !== "answered")
    return yield* refuse(
      `The host cannot derive a verdict: ${String(result.gap?.kind)} ${String(result.gap?.reason ?? "")}`.trim(),
    );
  const answer = sweepAnswerSchema.safeParse(result.answer);
  if (!answer.success) return yield* refuse("Unreadable clearance answer", 502);
  const segments = answer.data.segments;
  const blocking = segments
    .filter((s) => s.verdict === "HIT" || s.verdict === "NEAR")
    .sort((a, b) => (a.minGapFt ?? 0) - (b.minGapFt ?? 0));
  const unknown = segments.find((s) => s.verdict === "UNKNOWN");
  const nearest = blocking[0] ?? unknown;
  return {
    by: "host",
    verdict: blocking.length ? "full-blocked" : unknown ? "unknown" : "full-clear",
    valueFt: blocking[0] ? (blocking[0].minGapFt ?? 0) : null,
    method: "clearance-replay",
    clearance,
    witness: nearest?.nearest ?? null,
  } satisfies Measurement;
});

/**
 * Only the host binds a picture to the exact observation and derives a full verdict. A digest alone
 * cannot; nor can a caller's word.
 */
export const saveSpacePin = Effect.fn("Space.pin")(function* (input: Input) {
  const db = yield* AuthorityDb;
  const before = yield* db.fence.pipe(Effect.mapError(unavailable));
  if (!before.open) return yield* refuse(before.reason);
  const { basis, observationId } = input.selection;
  const selected = yield* (yield* DesignSelectionResolver).evidence({
    document: basis.key,
    observationId,
    basis,
    selection: { target: { kind: "live", basis }, intent: "live", origin: OBSERVED },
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

  // The picture: the observation's own retained scene, or a projection the host itself published
  // for this observation, with its retained receipt. Either must draw the subject as focus.
  const observed = manifest.scene?.sha256 === input.scene;
  const projectionId = spaceProjectionId(observationId, input.scene);
  const projection = observed ? Option.none() : yield* readSpaceProjection(projectionId);
  const bytes = observed
    ? scene
    : yield* Effect.map(
        (yield* HeavyReadCache).byId(HEAVY_READ_KINDS.spaceScene, projectionId, bytesCacheCodec),
        (cached) =>
          Option.isSome(cached) && cached.value.blob.sha256 === input.scene
            ? cached.value.value
            : null,
      );
  if (
    !observed &&
    (!bytes || Option.isNone(projection) || projection.value.value.artifact.id !== input.scene)
  )
    return yield* refuse("No verified projection for this observation");
  const header = bytes && isPsc1(bytes) ? readPsc1Header(bytes) : null;
  if (!header) return yield* refuse("Missing or corrupt scene");
  if (header.evidence.documentKey !== basis.key || header.evidence.revision !== basis.revision)
    return yield* refuse("The picture was drawn from another opening");
  if (!drawsFocus(header, input.subject))
    return yield* refuse("The picture does not draw the subject");

  // Every producer's gaps survive. One producer's repeated keys are distinct gaps (summed); two
  // producers naming one key describe the same missing things (the larger count stands).
  const merged = new Map<string, Gap>();
  const producers: ReadonlyArray<ReadonlyArray<Gap>> = [
    manifest.sources
      .filter((s) => s.availability !== "loaded")
      .map(({ placement }) => ({ placement, reason: "source-unread", count: 1 })),
    coverage.data,
    Option.isSome(projection) ? projection.value.value.omissions : [],
    input.omissions,
  ];
  for (const gaps of producers) {
    const own = new Map<string, Gap>();
    for (const gap of gaps) {
      const { placement, reason, subjectUniqueId } = gap;
      if (placement.hostDocumentKey !== basis.key || gap.count < 1)
        return yield* refuse("Invalid omission count or document");
      const key = JSON.stringify([placement.linkUniqueId ?? null, subjectUniqueId, reason]);
      const prior = own.get(key);
      own.set(key, prior ? { ...prior, count: prior.count + gap.count } : gap);
    }
    for (const [key, gap] of own)
      if ((merged.get(key)?.count ?? 0) < gap.count) merged.set(key, gap);
  }

  const measurement: Measurement =
    "derive" in input.measurement
      ? yield* deriveVerdict(input, input.measurement.clearance)
      : { ...input.measurement, by: "caller" };
  const parsed = spacePinSchema.safeParse({
    ...input,
    measurement,
    omissions: [...merged.values()],
    id: crypto.randomUUID(),
  });
  if (!parsed.success) return yield* refuse(parsed.error.message);
  const pin = parsed.data;
  if (!observed) {
    const kept = yield* (yield* BlobStore).put(bytes!, true).pipe(Effect.mapError(unavailable));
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
