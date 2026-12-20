/**
 * Immutable Space observations (model-knowledge J4 offline store). The host owns them in authority:
 * `historyKv` rows name a canonical manifest held in the durable `BlobStore`, and the manifest names
 * the retained geometry in SQLite. Batched chunks stay pending until the observation commits.
 * A failed or cancelled publication cannot expose a partial observation. The disposable
 * `HeavyReadCache` (`HEAVY_READ_KINDS.spaceScene`) never feeds this store.
 *
 * Every capture carries one `basisId`: the SHA-256 of its canonical `EvidenceBasis` (the host basis
 * plus every source placement exactly as read, C# `SameSources` equality). Captures are indexed by
 * it, so evidence of one model state never mixes with another's.
 *
 * Portable: no Node module. One canonical basis spelling (`documentBasisSchema`, C# `DocumentBasisRef`).
 */
import {
  canonicalRouteInput,
  documentBasisSchema,
  documentKeySchema,
  openFenceSchema,
  type DocumentBasisRef,
} from "@pe/host-contracts/agent";
import { selectionOriginSchema } from "../selection/schema.ts";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { z } from "zod";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb, BlobStore, type CoreDb, type Sha256 } from "../ports.ts";
import { Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import {
  coverageGapSchema,
  deferralDefect,
  focusReadingSchema,
  placedSourceSchema,
  SNAPSHOT_FRAME,
  spaceSearchSchema,
} from "./snapshot-wire.ts";
import { sourceObservationSchema, sourceReadingOf, sourceSchema } from "./sources.ts";
import {
  abandonGeometry,
  indexLinkMemory,
  lookupLinkMemory,
  readGeometry,
  retainGeometry,
  stageGeometry,
  type RememberedLinkHit,
} from "./geometry.ts";

export const SPACE_OBSERVATION_SCHEMA = "pe.space-observation/1";

const NS_RECORD = "space_obs";
export const NS_BASIS = "space_obs_basis";
const NS_BASIS_ID = "space_obs_basis_id";
/** The store's one commit counter: every new record takes the next value in its own transaction. */
const NS_SEQ = "space_obs_seq";
const SEQ_KEY = "commit";

const sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((value) => value as Sha256);
const blobRefSchema = z.strictObject({ sha256: sha256Schema, sizeBytes: z.int().nonnegative() });
/** ISO-8601 UTC exactly as `Date#toISOString` spells it, so stored dates sort as text. */
const instantSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value, {
    message: "observedAt must be a canonical ISO-8601 UTC instant",
  });
const chunkSchema = blobRefSchema.extend({
  sourceDocumentKey: documentKeySchema,
  uniqueId: z.string().min(1),
  versionGuid: z.string().min(1),
  representation: z.enum(["native-mesh", "native-curves", "ifc-mesh"]),
});
/**
 * The replayable C# `SpaceObservationSnapshot` exactly as the Revit producer emitted it. Its own
 * `observationId` is the producer's staging token: the authority ID is this manifest's digest, and
 * replay stamps it at query time. Staging parses a capture through this same schema before it
 * builds a manifest. Every member that decides what replay may prove is checked here exactly as
 * Pe.Space's `SnapshotDefect` checks it (`snapshot-wire.ts`); geometry and chunk bytes stay Pe.Space's.
 */
export const replaySnapshotSchema = z
  .looseObject({
    schemaVersion: z.literal(1),
    observedAt: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
    ruleVersion: z.string().min(1),
    frame: z.literal(SNAPSHOT_FRAME),
    basis: z.looseObject({
      hostDocumentKey: documentKeySchema,
      fence: openFenceSchema,
      revision: z.int().nonnegative(),
      /** C# `SourceObservation`s as read: the `EvidenceBasis` sources, compared whole. */
      sources: z.array(sourceObservationSchema).min(1),
    }),
    /** Empty for a focus-only capture; each search has at least one box. */
    searches: z.array(spaceSearchSchema),
    coverage: z.array(coverageGapSchema),
    sources: z.array(placedSourceSchema),
    chunks: z.array(z.looseObject({ sha256: sha256Schema, byteLength: z.int().nonnegative() })),
    focusReadings: z.array(focusReadingSchema).nullish(),
  })
  .superRefine((snapshot, ctx) => {
    const defect = deferralDefect(snapshot);
    if (defect) ctx.addIssue({ code: "custom", message: defect });
  });

const sameJson = (a: unknown, b: unknown) => canonicalRouteInput(a) === canonicalRouteInput(b);

/**
 * Everything one capture claims. Its canonical bytes' SHA-256 is the observation ID, so the ID binds
 * host and source bases, searched boxes, rules, omissions, chunk digests, placements, time, versions and
 * origin: a rehearsal and an observation of identical geometry are never one record.
 */
export const spaceObservationManifestSchema = z
  .strictObject({
    schema: z.literal(SPACE_OBSERVATION_SCHEMA),
    origin: selectionOriginSchema,
    inputSchema: z.string().min(1),
    ruleVersion: z.string().min(1),
    observedAt: instantSchema,
    host: documentBasisSchema,
    sources: z.array(sourceSchema).min(1),
    chunks: z.array(chunkSchema),
    /** Promised PSC1 scene bytes; null when the capture has no picture. */
    scene: blobRefSchema.nullable(),
    replay: replaySnapshotSchema,
  })
  .superRefine((m, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    // The reduced rows are the replay's own sources, so the two never name another model state.
    if (!sameJson(m.sources, m.replay.basis.sources.map(sourceReadingOf)))
      issue("the sources are the replay snapshot's sources as read");
    const placements = m.sources.map((s) => canonicalRouteInput(s.placement));
    if (new Set(placements).size !== placements.length) issue("each placement appears once");
    const hosts = m.sources.filter((s) => s.placement.linkUniqueId === null);
    if (hosts.length !== 1 || !sameJson(hosts[0]!.basis, m.host))
      issue("exactly one host source, read at the host basis");
    for (const s of m.sources) {
      if (s.placement.hostDocumentKey !== m.host.key) issue("every placement is in the host");
      if ((s.availability === "loaded") !== (s.basis !== null))
        issue("a source has a basis exactly when it was loaded");
    }
    const loaded = new Set(m.sources.flatMap((s) => (s.basis ? [s.basis.key] : [])));
    const versions = new Set<string>();
    const sizes = new Map<string, number>();
    for (const c of m.chunks) {
      if (!loaded.has(c.sourceDocumentKey)) issue("every chunk belongs to a loaded source");
      const version = canonicalRouteInput([
        c.sourceDocumentKey,
        c.uniqueId,
        c.versionGuid,
        c.representation,
      ]);
      if (versions.has(version)) issue("each element version is stored once");
      versions.add(version);
      if ((sizes.get(c.sha256) ?? c.sizeBytes) !== c.sizeBytes) issue("one digest, one size");
      sizes.set(c.sha256, c.sizeBytes);
    }
    // The replay snapshot is the same capture: same opening, same time, exactly the stored chunks.
    const { replay } = m;
    if (
      replay.basis.hostDocumentKey !== m.host.key ||
      !sameJson(replay.basis.fence, m.host.fence) ||
      replay.basis.revision !== m.host.revision ||
      Date.parse(replay.observedAt) !== Date.parse(m.observedAt) ||
      replay.ruleVersion !== m.ruleVersion
    )
      issue("the replay snapshot was taken at the host basis, time and rules");
    const cited = new Map(replay.chunks.map((c) => [c.sha256 as string, c.byteLength]));
    if (
      cited.size !== replay.chunks.length ||
      cited.size !== sizes.size ||
      [...sizes].some(([sha, size]) => cited.get(sha) !== size)
    )
      issue("the replay snapshot cites exactly the stored chunks, once each");
  });
export type SpaceObservationManifest = z.output<typeof spaceObservationManifestSchema>;
export type SpaceObservationChunk = SpaceObservationManifest["chunks"][number];

/**
 * The model state one capture read: the host basis and every source placement exactly as C#
 * `SameSources` compares them (placement, document, full revision incl. opening and key epoch,
 * availability, transform, open worksets), in placement order. Two captures share a `basisId`
 * exactly when Pe.Space would compose them; a host-only reading never equals one with a link.
 */
export const evidenceBasisIdOf = (manifest: SpaceObservationManifest): Sha256 => {
  const placementOf = (source: (typeof manifest.replay.basis.sources)[number]) =>
    canonicalRouteInput([source.placement.hostDocumentKey, source.placement.linkUniqueId ?? null]);
  const sources = manifest.replay.basis.sources
    .map((source) => ({ order: placementOf(source), source }))
    .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
    .map(({ source }) => source);
  return sha256Hex(canonicalRouteInput({ host: manifest.host, sources }));
};

const recordSchema = z.strictObject({
  observationId: sha256Schema,
  document: documentKeySchema,
  host: documentBasisSchema,
  observedAt: instantSchema,
  /** `evidenceBasisIdOf` its manifest: every capture of one model state shares it. */
  basisId: sha256Schema,
  origin: selectionOriginSchema,
  manifestSizeBytes: z.int().nonnegative(),
  committedMs: z.int().nonnegative(),
  /** Strictly increasing in commit order across the store; a History point keeps one watermark. */
  commitSeq: z.int().positive(),
  /** Conflicting captures displaced by this live re-read. Older points and exact IDs keep them. */
  supersedes: z.array(sha256Schema),
});
export type SpaceObservationRecord = z.output<typeof recordSchema>;
/**
 * The newest model state among captures of ONE opening: the capture Revit read last. One opening is
 * one Revit process and one clock, so its read time orders it truly; commit order does not (two
 * ingests race), and only breaks an exact tie. Never across openings (`rev-s1-commit-order-newest`).
 */
export const newestRead = (atOpening: ReadonlyArray<SpaceObservationRecord>) =>
  atOpening.reduce<SpaceObservationRecord | undefined>(
    (last, r) =>
      last === undefined ||
      r.observedAt > last.observedAt ||
      (r.observedAt === last.observedAt && r.commitSeq > last.commitSeq)
        ? r
        : last,
    undefined,
  );

/** One retained input byte that cannot be served, dated by the capture that cited it. */
export interface SpaceObservationGap {
  readonly role: "manifest" | "chunk" | "scene";
  readonly sha256: Sha256;
  readonly reason: "missing" | "corrupt";
  readonly observedAt: string;
}
export type VerifiedBlob =
  | { readonly kind: "verified"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt" };
/**
 * Every replay byte verified (size and SHA-256), or no bytes at all: a gap never carries a partial
 * set. The picture is not a replay input, so a missing one is its own gap beside verified chunks.
 */
export type VerifiedSpaceObservation =
  | {
      readonly kind: "verified";
      readonly record: SpaceObservationRecord;
      readonly manifest: SpaceObservationManifest;
      readonly chunks: ReadonlyArray<{
        readonly chunk: SpaceObservationChunk;
        readonly bytes: Uint8Array;
      }>;
      readonly scene: Uint8Array | null;
      readonly sceneGap: SpaceObservationGap | null;
    }
  | {
      readonly kind: "gap";
      readonly record: SpaceObservationRecord;
      readonly gaps: ReadonlyArray<SpaceObservationGap>;
    };

/** Bytes for one capture: every distinct chunk payload once, plus the promised PSC1 scene. */
export interface SpaceCapture {
  /** Live acquisition only. Re-attest the native sources after writing bytes, before publishing any reference. */
  readonly beforeCommit?: (manifest: SpaceObservationManifest) => Effect.Effect<void, Refused>;
  readonly supersedes?: readonly string[];
  readonly manifest: unknown;
  /** Each payload by the digest it was verified against where it crossed into this process. */
  readonly chunks: ReadonlyMap<Sha256, Uint8Array>;
  readonly scene: Uint8Array | null;
  readonly linkMemoryOnly?: boolean;
}
export interface Published {
  readonly record: SpaceObservationRecord;
  /** False for an existing observation, even when republishing repaired its payloads. */
  readonly created: boolean;
}

export class SpaceObservations extends Context.Service<
  SpaceObservations,
  {
    /** Evidence of its own opening and model state; never "current" (only a selector says that). */
    readonly publish: (capture: SpaceCapture) => Effect.Effect<Published, Refused>;
    /** Exact, whatever its origin: a miss is `None`, never another observation. */
    readonly getById: (
      observationId: string,
    ) => Effect.Effect<Option.Option<SpaceObservationRecord>, Refused>;
    /**
     * Observed captures at exactly this host basis (all four fields), newest first. Never by time.
     * Rehearsals are never indexed for real lookups. One host basis can hold several `basisId`s
     * (a link reloaded while the host revision stood).
     */
    readonly getByBasis: (
      basis: DocumentBasisRef,
    ) => Effect.Effect<ReadonlyArray<SpaceObservationRecord>, Refused>;
    /** Observed captures of exactly one model state (`basisId`), newest first. */
    readonly getByBasisId: (
      basisId: string,
    ) => Effect.Effect<ReadonlyArray<SpaceObservationRecord>, Refused>;
    /** The last `commitSeq` committed: every record at or below it is already stored. */
    readonly committedThrough: Effect.Effect<number, Refused>;
    readonly readVerifiedObservation: (
      observationId: string,
    ) => Effect.Effect<Option.Option<VerifiedSpaceObservation>, Refused>;
    /** File-backed manifest or scene. Geometry is verified with the owning observation. */
    readonly readVerifiedBlob: (
      sha256: Sha256,
      expectedSizeBytes?: number,
    ) => Effect.Effect<VerifiedBlob, Refused>;
    readonly lookupLinkMemory: (
      raw: unknown,
    ) => Effect.Effect<ReadonlyArray<RememberedLinkHit>, Refused>;
  }
>()("pe/SpaceObservations") {}

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const unavailable = (message: string) => () => refused("space.unavailable", 503, message);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
/** Index keys are `<JSON string>|<suffix>`; `}` sorts right after `|`, closing the prefix range. */
const prefixRange = (head: string) =>
  and(gt(historyKv.key, `${head}|`), lt(historyKv.key, `${head}}`));
/** All four basis fields, positionally: the exact-basis index key. Never a time, never a subset. */
const basisHead = (basis: DocumentBasisRef) =>
  JSON.stringify([
    basis.key,
    basis.source,
    basis.fence.incarnationId,
    basis.fence.openId,
    basis.fence.keyEpoch,
    basis.revision,
  ]);

export const readKv = (db: CoreDb, ns: string, key: string) =>
  db
    .select({ value: historyKv.value })
    .from(historyKv)
    .where(and(eq(historyKv.ns, ns), eq(historyKv.key, key)))
    .get()?.value;
const recordOf = (db: CoreDb, id: string): SpaceObservationRecord | undefined => {
  const value = readKv(db, NS_RECORD, id);
  return value === undefined ? undefined : recordSchema.parse(JSON.parse(value));
};
const idsUnder = (db: CoreDb, ns: string, head: string) =>
  db
    .select({ value: historyKv.value })
    .from(historyKv)
    .where(and(eq(historyKv.ns, ns), prefixRange(head)))
    .orderBy(desc(historyKv.key))
    .all()
    .map((row) => row.value);
/** Index rows are only written beside their record, so a missing record here is a corrupt store. */
const recordsOf = (db: CoreDb, ids: ReadonlyArray<string>) =>
  ids.map((id) => {
    const record = recordOf(db, id);
    if (!record) throw new Error(`Space observation index names absent record ${id}`);
    return record;
  });

export const makeSpaceObservations: Effect.Effect<
  SpaceObservations["Service"],
  never,
  AuthorityDb | BlobStore
> = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const blobs = yield* BlobStore;

  /** A store-shape failure (an index naming an absent record) is a refusal, never a defect. */
  const read = <A>(label: string, f: (db: CoreDb) => A): Effect.Effect<A, Refused> =>
    authority
      .read((db) => {
        try {
          return { ok: true as const, value: f(db) };
        } catch (cause) {
          return { ok: false as const, cause: String(cause) };
        }
      })
      .pipe(
        Effect.mapError(unavailable(label)),
        Effect.flatMap((result) =>
          result.ok
            ? Effect.succeed(result.value)
            : Effect.fail(refused("space.corrupt", 500, `${label}: ${result.cause}`)),
        ),
      );

  const readVerifiedBlob = (sha256: Sha256, expectedSizeBytes?: number) =>
    blobs.get(sha256).pipe(
      Effect.map(
        (found): VerifiedBlob =>
          Option.isNone(found)
            ? { kind: "missing" }
            : expectedSizeBytes !== undefined && found.value.byteLength !== expectedSizeBytes
              ? { kind: "corrupt" }
              : { kind: "verified", bytes: found.value },
      ),
      Effect.catchIf(
        (error) => error.code === "corrupt",
        () => Effect.succeed<VerifiedBlob>({ kind: "corrupt" }),
      ),
      Effect.mapError(unavailable(`Space observation blob ${sha256} could not be read`)),
    );

  const fenceOf = authority.fence.pipe(
    Effect.mapError(unavailable("Authority fence could not be read")),
  );

  const publish = Effect.fn("SpaceObservations.publish")(function* (
    capture: SpaceCapture,
    writer: string,
  ): Effect.fn.Return<Published, Refused> {
    const before = yield* fenceOf;
    if (!before.open) return yield* refused("space.fenced", 409, before.reason);
    const parsed = spaceObservationManifestSchema.safeParse(capture.manifest);
    if (!parsed.success) return yield* refused("space.invalid", 400, z.prettifyError(parsed.error));
    const manifest = parsed.data;

    // Check counts before writing; staging checks each chunk's digest and length against the manifest.
    const expected = new Map(manifest.chunks.map((c) => [c.sha256 as string, c.sizeBytes]));
    if (expected.size !== capture.chunks.size)
      return yield* refused("space.invalid", 400, "Chunk bytes do not match the manifest");
    if ((manifest.scene === null) !== (capture.scene === null))
      return yield* refused("space.invalid", 400, "Scene bytes do not match the manifest promise");
    if (manifest.scene && capture.scene!.byteLength !== manifest.scene.sizeBytes)
      return yield* refused("space.invalid", 400, "Scene bytes do not match the manifest length");

    const put = (bytes: Uint8Array) =>
      blobs
        .put(bytes, true)
        .pipe(Effect.mapError(unavailable("Space observation bytes could not be stored")));
    yield* stageGeometry(authority, writer, capture.chunks, expected);
    if (manifest.scene) {
      const scene = yield* put(capture.scene!);
      if (scene.sha256 !== manifest.scene.sha256)
        return yield* refused("space.invalid", 400, "Scene bytes do not match the manifest digest");
    }
    const manifestRef = capture.linkMemoryOnly
      ? null
      : yield* put(textEncoder.encode(canonicalRouteInput(manifest)));
    const observationId = manifestRef?.sha256 ?? ("" as Sha256);

    if (capture.beforeCommit) yield* capture.beforeCommit(manifest);
    // Every await is behind us. Fence, then one synchronous transaction with nothing between.
    const after = yield* fenceOf;
    if (!after.open || after.discardedAt !== before.discardedAt)
      return yield* refused(
        "space.fenced",
        409,
        after.open ? "Authority was reset during publication" : after.reason,
      );
    const committedMs = yield* Clock.currentTimeMillis;
    const document = manifest.host.key;
    const observed = manifest.origin.kind === "observed";
    const basisId = evidenceBasisIdOf(manifest);
    return yield* authority
      .tx("space.observation.publish", (tx): Published => {
        retainGeometry(tx, writer);
        indexLinkMemory(tx, manifest);
        if (capture.linkMemoryOnly) return { record: null!, created: false };
        const existing = recordOf(tx, observationId);
        if (existing) return { record: existing, created: false };
        const commitSeq = Number(readKv(tx, NS_SEQ, SEQ_KEY) ?? 0) + 1;
        const record: SpaceObservationRecord = {
          observationId,
          document,
          host: manifest.host,
          observedAt: manifest.observedAt,
          basisId,
          origin: manifest.origin,
          manifestSizeBytes: manifestRef!.sizeBytes,
          committedMs,
          commitSeq,
          supersedes: (capture.supersedes ?? []).flatMap((id) => {
            const prior = recordOf(tx, id);
            return observed && prior?.origin.kind === "observed" && prior.basisId === basisId
              ? [prior.observationId]
              : [];
          }),
        };
        const recordRow = { ns: NS_RECORD, key: observationId, value: JSON.stringify(record) };
        // Excluded at indexing: a rehearsal has its record (so an exact ID is refused by name) and
        // no basis row, so no real lookup can ever reach it.
        const rows = observed
          ? [
              recordRow,
              {
                ns: NS_BASIS,
                key: `${basisHead(manifest.host)}|${manifest.observedAt}|${observationId}`,
                value: observationId,
              },
              {
                ns: NS_BASIS_ID,
                key: `${JSON.stringify(basisId)}|${manifest.observedAt}|${observationId}`,
                value: observationId,
              },
            ]
          : [recordRow];
        tx.insert(historyKv).values(rows).returning({ key: historyKv.key }).all();
        tx.insert(historyKv)
          .values({ ns: NS_SEQ, key: SEQ_KEY, value: String(commitSeq) })
          .onConflictDoUpdate({
            target: [historyKv.ns, historyKv.key],
            set: { value: String(commitSeq) },
          })
          .returning({ key: historyKv.key })
          .all();
        return { record, created: true };
      })
      .pipe(Effect.mapError(unavailable("Space observation could not be committed")));
  });

  const getById = (observationId: string) =>
    read("Space observation lookup failed", (db) =>
      Option.fromUndefinedOr(recordOf(db, observationId)),
    );

  const getByBasis = (basis: DocumentBasisRef) =>
    read("Space observation lookup failed", (db) =>
      recordsOf(db, idsUnder(db, NS_BASIS, basisHead(basis))),
    );

  const getByBasisId = (basisId: string) =>
    read("Space observation lookup failed", (db) =>
      recordsOf(db, idsUnder(db, NS_BASIS_ID, JSON.stringify(basisId))),
    );

  const committedThrough = read("Space observation sequence could not be read", (db) =>
    Number(readKv(db, NS_SEQ, SEQ_KEY) ?? 0),
  );

  const readVerifiedObservation = Effect.fn("SpaceObservations.readVerifiedObservation")(function* (
    observationId: string,
  ): Effect.fn.Return<Option.Option<VerifiedSpaceObservation>, Refused> {
    const found = yield* getById(observationId);
    if (Option.isNone(found)) return Option.none();
    const record = found.value;
    const gap = (
      role: SpaceObservationGap["role"],
      sha256: Sha256,
      reason: SpaceObservationGap["reason"],
    ): SpaceObservationGap => ({ role, sha256, reason, observedAt: record.observedAt });

    const manifestBlob = yield* readVerifiedBlob(record.observationId, record.manifestSizeBytes);
    if (manifestBlob.kind !== "verified")
      return Option.some({
        kind: "gap",
        record,
        gaps: [gap("manifest", record.observationId, manifestBlob.kind)],
      });
    const decoded = spaceObservationManifestSchema.safeParse(
      yield* Effect.try({
        try: () => JSON.parse(textDecoder.decode(manifestBlob.bytes)) as unknown,
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined)),
    );
    if (!decoded.success || !sameJson(decoded.data.host, record.host))
      return Option.some({
        kind: "gap",
        record,
        gaps: [gap("manifest", record.observationId, "corrupt")],
      });
    const manifest = decoded.data;

    const distinct = [...new Map(manifest.chunks.map((c) => [c.sha256, c.sizeBytes]))];
    const bytes = new Map<string, Uint8Array>();
    const gaps: SpaceObservationGap[] = [];
    const geometry = yield* readGeometry(authority, distinct);
    for (const [sha] of distinct) {
      const blob = geometry.get(sha)!;
      if (blob.kind === "verified") bytes.set(sha, blob.bytes);
      else gaps.push(gap("chunk", sha, blob.kind));
    }
    if (gaps.length) return Option.some({ kind: "gap", record, gaps });
    let scene: Uint8Array | null = null;
    let sceneGap: SpaceObservationGap | null = null;
    if (manifest.scene) {
      const blob = yield* readVerifiedBlob(manifest.scene.sha256, manifest.scene.sizeBytes);
      if (blob.kind === "verified") scene = blob.bytes;
      else sceneGap = gap("scene", manifest.scene.sha256, blob.kind);
    }
    return Option.some({
      kind: "verified",
      record,
      manifest,
      chunks: manifest.chunks.map((chunk) => ({ chunk, bytes: bytes.get(chunk.sha256)! })),
      scene,
      sceneGap,
    });
  });

  return SpaceObservations.of({
    publish: (capture) =>
      Effect.suspend(() => {
        const writer = crypto.randomUUID();
        return publish(capture, writer).pipe(
          Effect.onError(() => abandonGeometry(authority, writer)),
        );
      }),
    getById,
    getByBasis,
    getByBasisId,
    committedThrough,
    readVerifiedObservation,
    readVerifiedBlob: (sha256, expectedSizeBytes) => readVerifiedBlob(sha256, expectedSizeBytes),
    lookupLinkMemory: (request) => lookupLinkMemory(authority, request),
  });
});

/** `SpaceObservations` over `AuthorityDb` and the durable `BlobStore`. */
export const spaceObservationsLayer: Layer.Layer<
  SpaceObservations,
  never,
  AuthorityDb | BlobStore
> = Layer.effect(SpaceObservations, makeSpaceObservations);
