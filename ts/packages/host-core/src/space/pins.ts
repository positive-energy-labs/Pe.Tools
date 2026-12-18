import {
  type spacePinInputSchema,
  type spacePinMeasurementSchema,
  spacePinSchema,
  type spacePinReadSchema,
  spaceSceneAnswerSchema,
  subjectOf,
} from "@pe/host-contracts/agent";
import { eq } from "drizzle-orm";
import { Clock, Effect, Option } from "effect";
import { z } from "zod";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb, BlobStore, type Sha256 } from "../ports.ts";
import { DesignSelectionResolver, OBSERVED } from "../selection/index.ts";
import { Refused } from "../services.ts";
import { readKv, SpaceObservations } from "./observations.ts";
import { commitPinSeq, pinSeqOf } from "./pin-seq.ts";
import { makeMovedFacts } from "../reads/reading-facts.ts";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { materializePicture, recipesOf } from "./recipes.ts";
import { drawsFocus, readPsc1Header } from "./psc1.ts";
import { querySpace, redraw } from "./replay.ts";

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

/**
 * The verdict Pe.Space gives for the pin's own path, swept with the caller's profile over the whole
 * pinned evidence set (strict, unexempted volume of `path[0]..path[n]`). The engine says `full-*`
 * only over complete coverage; a pin whose picture carries omissions is not complete either, so its
 * `full-clear` stands as `sampled-gap`. A gap (missing coverage, unread source, no executor)
 * refuses the pin rather than weakening the claim.
 */
const deriveVerdict = Effect.fn("Space.pinVerdict")(function* (
  selection: z.output<typeof spacePinSchema>["selection"],
  path: Input["path"],
  clearance: Extract<Input["measurement"], { derive: "clearance" }>["clearance"],
  omitted: boolean,
) {
  const profile = {
    widthFt: clearance.widthFt,
    heightFt: clearance.heightFt,
    clearanceFt: clearance.clearanceFt,
  };
  const result = yield* querySpace(
    {
      ...selection,
      question: {
        kind: "clearance",
        clearance: { ...profile, polyline: path },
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
 * Only the host binds a picture to the exact evidence set and derives a full verdict. A digest alone
 * cannot; nor can a caller's word.
 */
export const saveSpacePin = Effect.fn("Space.pin")(function* (input: Input) {
  if ("alternative" in input.selection)
    return yield* new Refused({
      problem: "space.pin-alternative",
      status: 409,
      message: "An alternative picture cannot be saved as an observed pin.",
    });
  const db = yield* AuthorityDb;
  const before = yield* db.fence.pipe(Effect.mapError(unavailable));
  if (!before.open) return yield* refuse(before.reason);
  const { basis, observationIds } = input.selection;
  const selected = yield* (yield* DesignSelectionResolver).evidence({
    document: basis.key,
    observationIds,
    basis,
    selection: { target: { kind: "live", basis }, intent: "live", origin: OBSERVED },
  });
  if (selected.kind === "gap") return yield* refuse(selected.gap.reason);
  const ref = subjectOf(input.subject);
  const link = ref.placement?.links[0] ?? null;
  const store = yield* SpaceObservations;
  const producers: Gap[][] = [];
  let retained: Uint8Array | null = null;
  let present = false;
  for (const { observationId } of selected.records) {
    const found = yield* store.readVerifiedObservation(observationId);
    if (Option.isNone(found) || found.value.kind === "gap")
      return yield* refuse("Missing or corrupt observation");
    const { manifest, scene } = found.value;
    const source = manifest.sources.find((s) => s.placement.linkUniqueId === link);
    if (
      !source?.basis ||
      ref.keyKind !== "UniqueId" ||
      typeof ref.key !== "string" ||
      (ref.source && ref.source !== source.basis.key) ||
      (ref.placement && (ref.placement.host !== basis.key || ref.placement.links.length !== 1))
    )
      return yield* refuse("Subject is absent from the selected placement");
    const sources = placed.safeParse(manifest.replay.sources);
    if (
      sources.data?.some(
        (s) =>
          (s.placement.linkUniqueId ?? null) === link &&
          s.elements.some((e) => e.subjectUniqueId === ref.key),
      )
    )
      present = true;
    const coverage = spaceSceneAnswerSchema.shape.omissions.safeParse(manifest.replay.coverage);
    if (!coverage.success) return yield* refuse("Unreadable coverage");
    producers.push(
      manifest.sources
        .filter((s) => s.availability !== "loaded")
        .map(({ placement }) => ({ placement, reason: "source-unread", count: 1 })),
      coverage.data,
    );
    if (selected.records.length === 1 && manifest.scene?.sha256 === input.scene) retained = scene;
  }
  if (!present) return yield* refuse("Subject is absent from the selected placement");

  // A digest may have many receipts, including proposals. Only the exact observed
  // replay in resolver order can authorize this projection or re-draw its bytes.
  const projections = (yield* recipesOf(input.scene)).filter(
    ({ alternative, contributingObservationIds: ids }) =>
      alternative === null &&
      ids.length === selected.records.length &&
      ids.every((id, index) => id === selected.records[index]?.observationId),
  );
  if (!retained && !projections.length)
    return yield* refuse("No verified projection for this evidence set");
  const bytes =
    retained ?? Option.getOrNull(yield* materializePicture(input.scene, redraw, projections));
  const header = bytes ? readPsc1Header(bytes) : null;
  if (!header) return yield* refuse("Missing or corrupt scene");
  if (header.evidence.documentKey !== basis.key || header.evidence.revision !== basis.revision)
    return yield* refuse("The picture was drawn from another opening");
  if (!drawsFocus(header, input.subject))
    return yield* refuse("The picture does not draw the subject");

  // Every producer's gaps survive. One producer's repeated keys are distinct gaps (summed); two
  // producers naming one key describe the same missing things (the larger count stands).
  const merged = new Map<string, Gap>();
  producers.push(...projections.map((projection) => projection.omissions), input.omissions);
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
      ? yield* deriveVerdict(
          input.selection,
          input.path,
          input.measurement.clearance,
          merged.size > 0,
        )
      : { ...input.measurement, by: "caller" };
  const parsed = spacePinSchema.safeParse({
    ...input,
    measurement,
    omissions: [...merged.values()],
    id: crypto.randomUUID(),
    pinnedAtMs: yield* Clock.currentTimeMillis,
  });
  if (!parsed.success) return yield* refuse(parsed.error.message);
  const pin = parsed.data;
  if (!retained) {
    const kept = yield* (yield* BlobStore).put(bytes!, true).pipe(Effect.mapError(unavailable));
    if (kept.sha256 !== pin.scene) return yield* refuse("Scene digest mismatch");
  }
  const after = yield* db.fence.pipe(Effect.mapError(unavailable));
  if (!after.open || after.discardedAt !== before.discardedAt)
    return yield* refuse("Authority changed during pinning");
  const moved = yield* makeMovedFacts;
  yield* db
    .tx("space.pin", (tx) => {
      tx.insert(historyKv)
        .values({ ns, key: pin.id, value: JSON.stringify(pin) })
        .returning({ key: historyKv.key })
        .all();
      commitPinSeq(tx, pin.id);
      // The pin's document Timeline moved.
      moved(tx, [feedDep.document(pin.selection.basis.key)], pin.pinnedAtMs);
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
  return { pin, gaps: yield* pinGaps(pin) };
});

type Pin = z.output<typeof spacePinSchema>;
/** Each pinned input that can no longer be served: the pin itself stays readable. */
export const pinGaps = Effect.fn("Space.pinGaps")(function* (pin: Pin) {
  const store = yield* SpaceObservations;
  const gaps: z.output<typeof spacePinReadSchema>["gaps"] = [];
  for (const observationId of pin.selection.observationIds) {
    const evidence = Option.getOrNull(yield* store.readVerifiedObservation(observationId));
    if (!evidence) gaps.push({ role: "manifest", reason: "missing", sha256: observationId });
    else if (evidence.kind === "gap")
      for (const { role, sha256, reason } of evidence.gaps) gaps.push({ role, sha256, reason });
  }
  const scene = yield* store.readVerifiedBlob(pin.scene as Sha256);
  if (scene.kind !== "verified")
    gaps.push({ role: "scene", sha256: pin.scene, reason: scene.kind });
  return gaps;
});

/**
 * Every readable pin kept of one document's model, in commit order; a row that does not decode
 * names no document. With `through`, only pins committed at or below that sealed sequence.
 */
export const listSpacePins = Effect.fn("Space.listPins")(function* (
  document: string,
  through?: number,
) {
  const rows = yield* (yield* AuthorityDb)
    .read((db) =>
      db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(eq(historyKv.ns, ns))
        .all()
        .flatMap(({ value }) => {
          const pin = decodePin(value);
          const seq = pin ? pinSeqOf(db, pin.id) : undefined;
          return pin && seq !== undefined && pin.selection.basis.key === document
            ? [{ pin, seq }]
            : [];
        }),
    )
    .pipe(Effect.mapError(unavailable));
  return rows
    .filter(({ seq }) => through === undefined || seq <= through)
    .sort((a, b) => a.seq - b.seq)
    .map(({ pin }) => pin);
});
const decodePin = (value: string): Pin | null => {
  try {
    const pin = spacePinSchema.safeParse(JSON.parse(value));
    return pin.success ? pin.data : null;
  } catch {
    return null;
  }
};
