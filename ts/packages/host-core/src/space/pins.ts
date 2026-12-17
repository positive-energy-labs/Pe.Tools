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

/** C# `SweepAnswer` as far as a pin keeps it: the engine's verdict, value and witnesses. */
const sweepVerdictSchema = z.looseObject({
  verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]),
  minClearanceFt: z.number().nullish(),
  obstructions: z.array(z.unknown()),
});

/** Placed launch element passed to Pe.Space's geometric start-cap exit rule for the pin's own subject. */
interface LaunchElement {
  readonly documentKey: string;
  readonly placement: {
    readonly hostDocumentKey: string;
    readonly linkUniqueId: string | null;
  };
  readonly subjectUniqueId: string;
}

/**
 * The verdict Pe.Space gives for the pin's own path, swept with the caller's profile over the whole
 * pinned observation. On pins, the host always sets `launchElement` to the pin's own verified
 * subject (and refuses it from pin requests), so Pe.Space ignores only a clean outward start-cap
 * exit at `path[0]` while still blocking any through-body penetration, interior start, grazing, or
 * re-entry. The engine says `full-*` only over complete coverage; a pin whose picture carries
 * omissions is not complete either, so its `full-clear` stands as `sampled-gap`. A gap (missing
 * coverage, unread source, undecidable launch geometry, no executor) refuses the pin rather than
 * weakening the claim.
 */
const deriveVerdict = Effect.fn("Space.pinVerdict")(function* (
  input: Input,
  clearance: Extract<Input["measurement"], { derive: "clearance" }>["clearance"],
  launchElement: LaunchElement,
  omitted: boolean,
) {
  const { basis, observationId } = input.selection;
  const profile = {
    widthFt: clearance.widthFt,
    heightFt: clearance.heightFt,
    clearanceFt: clearance.clearanceFt,
  };
  const result = yield* querySpace(
    {
      observationId,
      basis,
      question: {
        kind: "clearance",
        clearance: { ...profile, polyline: input.path, launchElement },
      },
    },
    null,
  );
  if (result.status !== "answered")
    return yield* refuse(
      `The host cannot derive a verdict: ${String(result.gap?.kind)} ${String(result.gap?.reason ?? "")}`.trim(),
    );
  const answer = sweepVerdictSchema.safeParse(result.answer);
  if (!answer.success) return yield* refuse("Unreadable clearance answer", 502);
  const { verdict, minClearanceFt, obstructions } = answer.data;
  return {
    by: "host",
    verdict: verdict === "full-clear" && omitted ? "sampled-gap" : verdict,
    valueFt: minClearanceFt ?? null,
    method: "engine-sweep",
    clearance: profile,
    obstructions,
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
    ref.keyKind !== "UniqueId" ||
    typeof ref.key !== "string" ||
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

  const launchElement: LaunchElement = {
    documentKey: source.basis.key,
    placement: {
      hostDocumentKey: source.placement.hostDocumentKey,
      linkUniqueId: source.placement.linkUniqueId,
    },
    subjectUniqueId: ref.key,
  };
  const measurement: Measurement =
    "derive" in input.measurement
      ? yield* deriveVerdict(input, input.measurement.clearance, launchElement, merged.size > 0)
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
