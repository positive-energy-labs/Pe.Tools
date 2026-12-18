/**
 * `DesignAlternatives` (ADR 0075, J6): named design options forked from one immutable History
 * point with an explicit design parent. Each revision is immutable: its Work and evidence are
 * content-addressed bytes, durable in `BlobStore` before any `kv` row names them, so they outlive
 * the disposable cache, undo pruning (live Work keeps 256 edits) and point retention alike.
 *
 * Adoption copies intent into the live Work owners: every affected Work publishes together, or none
 * does and the conflicts come back editable. The alternative itself is never consumed.
 */
import {
  canonicalTargetKey,
  parameterValuesWork,
  spacePinSchema,
  PARAMETER_VALUES_ROUTE,
  SPACE_PROPOSALS_ROUTE,
  type adoptedSchema,
  type alternativeViewSchema,
  type CanonicalTarget,
  type DocumentKey,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { z } from "zod";
import { AuthorityDb, BlobStore, type CoreDb, type Sync, type Writer } from "../ports.ts";
import { CheckpointHistory, Refused, WorkRoutes, WorkWrite } from "../services.ts";
import { makeAlternativeReader } from "./alternative-reader.ts";
import { proposalsSchema, validateProposals } from "../selection/proposals.ts";
import { workAddress } from "../journal/json.ts";
import { authorOf, readWork } from "../journal/work-rows.ts";
import { workContentBytes } from "../selection/inputs.ts";
import { readKv } from "../space/observations.ts";
import type { FactClock } from "../reads/fact-clock.ts";
import { makeMovedFacts } from "../reads/reading-facts.ts";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { parameterValuesDocSchema, type ParameterValue } from "../selection/targets.ts";
import { mergeAdoption, type AdoptionResolution, type MergedConflict } from "./adoption.ts";
import {
  between,
  headSchema,
  insert,
  mergeEvidence,
  NS_ADOPT,
  NS_DOC,
  NS_HEAD,
  NS_NAME,
  NS_PIN,
  NS_REV,
  parseRow,
  revKey,
  summarize,
  upsert,
  type AlternativeEvidence,
  type AlternativeSummary,
  type Head,
  type Revision,
} from "./alternative-rows.ts";

export type { AlternativeSummary };

export const MAX_ALTERNATIVES_PER_DOCUMENT = 64;
export const MAX_ALTERNATIVE_REVISIONS = 1024;
const ADOPT_ATTEMPTS = 3;

export type AlternativeView = z.infer<typeof alternativeViewSchema>;

/** Schedule reading bytes kept as evidence; the id is the reading's own content id. */
export interface ReadingEvidence {
  readonly id: string;
  readonly bytes: Uint8Array;
}
export interface ForkInput {
  readonly document: DocumentKey;
  readonly point: string;
  readonly name: string;
  readonly parent?: { readonly alternativeId: string; readonly revision: number } | undefined;
  readonly readings: ReadonlyArray<ReadingEvidence>;
  readonly pins: ReadonlyArray<string>;
}
export type ReviseInput = {
  readonly expectedRevision: number;
  readonly work?: ReadonlyArray<{ readonly key: WorkKey; readonly doc: unknown }>;
  readonly readings?: ReadonlyArray<ReadingEvidence>;
} & ( // Parameters stage only into the document they were resolved in; Work keys name their own.
  | { readonly expectedDocument: DocumentKey; readonly parameters: ReadonlyArray<StagedValue> }
  | { readonly expectedDocument?: DocumentKey; readonly parameters?: undefined }
);
/** Null `value` withdraws the staged value. */
type StagedValue = { target: CanonicalTarget; name: string | null; value: ParameterValue | null };
export type AdoptResult =
  | z.infer<typeof adoptedSchema>
  | {
      readonly kind: "conflicts";
      readonly alternative: { readonly alternativeId: string; readonly revision: number };
      readonly live: ReadonlyArray<{ readonly key: WorkKey; readonly revision: number }>;
      readonly conflicts: ReadonlyArray<MergedConflict>;
    };

export class DesignAlternatives extends Context.Service<
  DesignAlternatives,
  {
    readonly fork: (input: ForkInput, by: Writer) => Effect.Effect<AlternativeView, Refused>;
    readonly list: (document: DocumentKey) => Effect.Effect<AlternativeSummary[], Refused>;
    /** One exact revision (the latest when omitted), with its Work documents verified. */
    readonly get: (id: string, revision?: number) => Effect.Effect<AlternativeView, Refused>;
    /** A new immutable revision over the latest one, fenced by `expectedRevision`. */
    readonly revise: (
      id: string,
      input: ReviseInput,
      by: Writer,
    ) => Effect.Effect<AlternativeView, Refused>;
    readonly adopt: (
      id: string,
      input: {
        readonly expectedRevision: number;
        readonly resolutions: ReadonlyArray<AdoptionResolution>;
      },
      by: Writer,
    ) => Effect.Effect<AdoptResult, Refused>;
    /** The schedule readings a revision keeps as evidence, verified. */
    readonly readings: (
      id: string,
      revision?: number,
    ) => Effect.Effect<ReadonlyArray<ReadingEvidence>, Refused>;
  }
>()("pe/DesignAlternatives") {}

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const unavailable = () =>
  refused("alternative.unavailable", 503, "Alternative storage could not be read or written");

const sameWork = (a: WorkKey, b: WorkKey) => workAddress(a) === workAddress(b);
const emptyParameters: { targets: Record<string, unknown> } = { targets: {} };

export const makeDesignAlternatives = Effect.gen(function* () {
  const authority = yield* AuthorityDb;
  const blobs = yield* BlobStore;
  const history = yield* CheckpointHistory;
  const routes = yield* WorkRoutes;
  const workWrite = yield* WorkWrite;
  // Fork, revision and adoption move the document's Timeline (`feedDep.document`).
  const movedFacts = yield* makeMovedFacts;
  const moved = (tx: CoreDb, document: DocumentKey, atMs: number) =>
    movedFacts(tx, [feedDep.document(document)], atMs);

  // The canonical owner's own rules: a staged value is keyed by its target, nothing else.
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      routes.register(PARAMETER_VALUES_ROUTE, {
        schemaVersion: 1,
        check: (doc) => {
          const parsed = parameterValuesDocSchema.safeParse(doc);
          return parsed.success ? null : z.prettifyError(parsed.error);
        },
      }),
    ),
    (release) => Effect.sync(release),
  );

  const read = <A>(f: (db: CoreDb) => Sync<A>) =>
    authority.read(f).pipe(Effect.mapError(unavailable));

  /** Durable bytes before any reference: the one way content enters an alternative. */
  const keep = (bytes: Uint8Array) =>
    blobs.put(bytes, true).pipe(
      Effect.map((ref) => ({ sha256: ref.sha256 as string, sizeBytes: bytes.byteLength })),
      Effect.mapError(unavailable),
    );
  const { fetch, loadHead, loadRevision } = yield* makeAlternativeReader;

  const adoptionsOf = (id: string) =>
    read((db) =>
      between(db, NS_ADOPT, id).flatMap(({ value }) => {
        try {
          return [JSON.parse(value) as unknown];
        } catch {
          return [];
        }
      }),
    );

  /** Every Work document of a revision, verified; an unreadable one is a gap, never a guess. */
  const docsOf = Effect.fn("Alternatives.docs")(function* (
    refs: ReadonlyArray<Revision["work"][number]>,
  ) {
    const docs: { key: WorkKey; doc: unknown }[] = [];
    const gaps: { subject: string; reason: "missing" | "corrupt" }[] = [];
    for (const ref of refs) {
      const found = yield* fetch(ref.sha256);
      if (found.kind !== "verified")
        gaps.push({ subject: workAddress(ref.key), reason: found.kind });
      else docs.push({ key: ref.key, doc: JSON.parse(new TextDecoder().decode(found.bytes)) });
    }
    return { docs, gaps };
  });

  const view = Effect.fn("Alternatives.view")(function* (head: Head, rev: Revision) {
    const { docs, gaps } = yield* docsOf(rev.work);
    return {
      ...summarize(head, rev, yield* adoptionsOf(head.alternativeId)),
      docs: docs as AlternativeView["docs"],
      base: head.base,
      gaps,
    } satisfies AlternativeView;
  });

  const get = Effect.fn("Alternatives.get")(function* (id: string, revision?: number) {
    const head = yield* loadHead(id);
    return yield* view(head, yield* loadRevision(head, revision ?? head.latest));
  });

  const keepReadings = Effect.fn("Alternatives.keepReadings")(function* (
    readings: ReadonlyArray<ReadingEvidence>,
  ) {
    const kept: AlternativeEvidence[] = [];
    for (const reading of readings)
      kept.push({ kind: "schedule-reading", id: reading.id, ...(yield* keep(reading.bytes)) });
    return kept;
  });
  /** The History point's Work, kept again under an alternative: idempotent, never trusted unhashed. */
  const baseOf = Effect.fn("Alternatives.baseOf")(function* (input: ForkInput) {
    const point = yield* history.at(input.point);
    if (Option.isNone(point))
      return yield* refused(
        "history.unavailable",
        409,
        `History point '${input.point}' is unavailable`,
      );
    if (point.value.point.document !== input.document)
      return yield* refused(
        "selection.document-mismatch",
        409,
        `History point '${input.point}' is of another document`,
      );
    const lost = point.value.gaps.filter((gap) => gap.role === "work");
    if (lost.length > 0)
      return yield* refused(
        "alternative.base-gap",
        409,
        `History point '${input.point}' cannot serve its Work for ${lost.map((g) => g.subject).join(", ")}`,
      );
    const base: Head["base"] = [];
    for (const captured of point.value.work)
      base.push({
        key: captured.key,
        revision: captured.revision,
        ...(yield* keep(workContentBytes(captured.doc))),
      });
    return base;
  });

  const fork = Effect.fn("Alternatives.fork")(function* (input: ForkInput, by: Writer) {
    // A design child shares its parent's base: adoption diffs base against chosen, so a base from
    // any other point would replay the History between the two points as the design's own edits.
    const parent = input.parent
      ? { ...input.parent, head: yield* loadHead(input.parent.alternativeId) }
      : null;
    if (parent && parent.head.document !== input.document)
      return yield* refused(
        "selection.document-mismatch",
        409,
        "A design parent must be an alternative of the same document",
      );
    if (parent && parent.head.basePointId !== input.point)
      return yield* refused(
        "alternative.parent-base",
        409,
        `A design child forks from its parent's point '${parent.head.basePointId}', not '${input.point}'`,
      );
    const base = parent ? parent.head.base : yield* baseOf(input);
    let work: Revision["work"] = base.map(({ key, sha256, sizeBytes }) => ({
      key,
      sha256,
      sizeBytes,
    }));
    let evidence: AlternativeEvidence[] = [];
    if (parent) {
      const parentRev = yield* loadRevision(parent.head, parent.revision);
      work = parentRev.work;
      evidence = [...parentRev.evidence];
    }
    evidence = mergeEvidence(evidence, yield* keepReadings(input.readings));
    for (const id of input.pins) {
      const raw = yield* read((db) => readKv(db, NS_PIN, id));
      const pin = parseRow(spacePinSchema, raw);
      if (!pin || pin.selection.basis.key !== input.document)
        return yield* refused("alternative.pin", 409, `Pin '${id}' is not a pin of this document`);
      evidence = mergeEvidence(evidence, [
        { kind: "space-pin", id, ...(yield* keep(new TextEncoder().encode(raw!))) },
      ]);
    }

    const atMs = yield* Clock.currentTimeMillis;
    const alternativeId = crypto.randomUUID();
    const head: Head = {
      document: input.document,
      alternativeId,
      name: input.name,
      basePointId: input.point,
      parent: parent ? { alternativeId: parent.alternativeId, revision: parent.revision } : null,
      createdAtMs: atMs,
      latest: 0,
      base,
    };
    const rev: Revision = { revision: 0, atMs, author: authorOf(by.caller), work, evidence };
    const written = yield* authority
      .tx("alternative.fork", (tx) => {
        if (readKv(tx, NS_NAME, `${input.document}\0${input.name}`) !== undefined)
          return "name-taken" as const;
        if (between(tx, NS_DOC, input.document).length >= MAX_ALTERNATIVES_PER_DOCUMENT)
          return "full" as const;
        insert(tx, NS_NAME, `${input.document}\0${input.name}`, alternativeId);
        insert(tx, NS_DOC, `${input.document}\0${alternativeId}`, alternativeId);
        insert(tx, NS_HEAD, alternativeId, head);
        insert(tx, NS_REV, revKey(alternativeId, 0), rev);
        moved(tx, input.document, atMs);
        return "ok" as const;
      })
      .pipe(Effect.mapError(unavailable));
    if (written === "name-taken")
      return yield* refused(
        "alternative.name-taken",
        409,
        `An alternative named '${input.name}' exists`,
      );
    if (written === "full")
      return yield* refused(
        "alternative.full",
        507,
        `A document keeps at most ${MAX_ALTERNATIVES_PER_DOCUMENT} alternatives`,
      );
    return yield* view(head, rev);
  });

  const list = Effect.fn("Alternatives.list")(function* (document: DocumentKey) {
    const ids = yield* read((db) => between(db, NS_DOC, document).map((row) => row.value));
    const out: AlternativeSummary[] = [];
    for (const id of ids) {
      const head = yield* loadHead(id);
      out.push(summarize(head, yield* loadRevision(head, head.latest), yield* adoptionsOf(id)));
    }
    return out;
  });

  const revise = Effect.fn("Alternatives.revise")(function* (
    id: string,
    input: ReviseInput,
    by: Writer,
  ) {
    const head = yield* loadHead(id);
    // The document the caller resolved its edit against, refused before any byte is kept.
    const claimed = input.expectedDocument ?? (input.parameters ? null : head.document);
    if (claimed !== head.document)
      return yield* refused(
        "selection.document-mismatch",
        409,
        "The alternative is of another document",
      );
    if (input.expectedRevision !== head.latest)
      return yield* refused(
        "alternative.stale",
        409,
        `Alternative '${head.name}' is at revision ${head.latest}, not ${input.expectedRevision}`,
      );
    if (head.latest + 1 >= MAX_ALTERNATIVE_REVISIONS)
      return yield* refused("alternative.full", 507, `Alternative '${head.name}' is full`);
    const latest = yield* loadRevision(head, head.latest);
    const { docs, gaps } = yield* docsOf(latest.work);
    if (gaps.length > 0)
      return yield* refused(
        "alternative.gap",
        409,
        `Alternative '${head.name}' has unreadable Work`,
      );
    const next = new Map(docs.map(({ key, doc }) => [workAddress(key), { key, doc }]));
    for (const { key, doc } of input.work ?? []) {
      if (key.binding !== "document" || key.target !== head.document)
        return yield* refused(
          "selection.document-mismatch",
          409,
          `Work ${workAddress(key)} is not Work of ${head.document}`,
        );
      next.set(workAddress(key), { key, doc });
    }
    if (input.parameters?.length) {
      const key = parameterValuesWork(head.document);
      const doc = structuredClone(
        (next.get(workAddress(key))?.doc as { targets: Record<string, unknown> } | undefined) ??
          emptyParameters,
      );
      for (const { target, name, value } of input.parameters) {
        if (value === null) delete doc.targets[canonicalTargetKey(target)];
        else doc.targets[canonicalTargetKey(target)] = { target, name, value };
      }
      next.set(workAddress(key), { key, doc });
    }
    const work: Revision["work"] = [];
    for (const { key, doc } of next.values()) {
      if (doc === null || doc === undefined)
        return yield* refused(
          "work.invalid",
          422,
          "A Work document must be a JSON value other than null",
        );
      const invalid =
        key.route === SPACE_PROPOSALS_ROUTE
          ? validateProposals(doc, head.document)
          : routes.check(key.route, doc);
      if (invalid) return yield* invalid;
      work.push({ key, ...(yield* keep(workContentBytes(doc))) });
    }
    const rev: Revision = {
      revision: head.latest + 1,
      atMs: yield* Clock.currentTimeMillis,
      author: authorOf(by.caller),
      work,
      evidence: mergeEvidence(latest.evidence, yield* keepReadings(input.readings ?? [])),
    };
    const nextHead: Head = { ...head, latest: rev.revision };
    const written = yield* authority
      .tx("alternative.revise", (tx) => {
        const stored = parseRow(headSchema, readKv(tx, NS_HEAD, id));
        if (stored?.latest !== head.latest) return false;
        insert(tx, NS_REV, revKey(id, rev.revision), rev);
        upsert(tx, NS_HEAD, id, nextHead);
        moved(tx, head.document, rev.atMs);
        return true;
      })
      .pipe(Effect.mapError(unavailable));
    if (!written)
      return yield* refused(
        "alternative.stale",
        409,
        `Alternative '${head.name}' moved; re-read it`,
      );
    return yield* view(nextHead, rev);
  });

  const adoptOnce = Effect.fn("Alternatives.adoptOnce")(function* (
    head: Head,
    chosen: AlternativeView,
    resolutions: ReadonlyArray<AdoptionResolution>,
    by: Writer,
  ): Effect.fn.Return<AdoptResult, Refused> {
    const { docs: baseDocs, gaps } = yield* docsOf(head.base);
    if (gaps.length > 0)
      return yield* refused("alternative.base-gap", 409, "The base point's Work is unreadable");
    const keys = [...chosen.docs.map((d) => d.key), ...head.base.map((b) => b.key)].filter(
      (key, i, all) =>
        key.route !== SPACE_PROPOSALS_ROUTE && all.findIndex((other) => sameWork(other, key)) === i,
    );
    const live = yield* read((db) => keys.map((key) => ({ key, ...readWork(db, key, routes) })));
    const sides = live.map(({ key, doc, revision }) => ({
      key,
      base: baseDocs.find((d) => sameWork(d.key, key))?.doc,
      chosen: chosen.docs.find((d) => sameWork(d.key, key))?.doc,
      current: { doc: doc ?? undefined, revision },
    }));
    // The alternative's own Work only: a route it does not hold is not part of its design.
    const merge = mergeAdoption(
      sides.filter((side) => side.chosen !== undefined),
      resolutions,
    );
    const alternative = { alternativeId: head.alternativeId, revision: chosen.revision };
    if (merge.kind === "conflicts")
      return {
        kind: "conflicts" as const,
        alternative,
        live: live.map(({ key, revision }) => ({ key, revision })),
        conflicts: merge.conflicts,
      };
    // A withdrawn sketch holds zero edits. Report each remaining edit without publishing it.
    const proposals = chosen.docs.find(({ key }) => key.route === SPACE_PROPOSALS_ROUTE);
    const parsed = proposals && proposalsSchema.safeParse(proposals.doc);
    if (parsed && !parsed.success)
      return yield* refused(
        "alternative.gap",
        409,
        "The alternative’s spatial proposals cannot be read.",
      );
    const skipped = (parsed?.data.edits ?? []).map(({ id }) => ({
      id,
      reason: "spatial-proposal" as const,
    }));
    if (!merge.puts.length)
      return { kind: "nothing-to-adopt", alternative, published: [], skipped };
    const writes = yield* workWrite.putAll(
      merge.puts.map(({ key, doc, expectedRevision }) => ({
        key,
        update: {
          doc,
          expectedRevision,
          label: `Adopt ${head.name}`,
          meta: { adoptedFrom: alternative },
        },
      })),
      by,
    );
    const [first, ...others] = writes.map(({ key, revision }) => ({ key, revision }));
    if (!first) return yield* Effect.die(new Error("Work publication returned no revisions"));
    const [proposal, ...rest] = skipped;
    return proposal
      ? {
          kind: "adopted-with-skips",
          alternative,
          published: [first, ...others],
          skipped: [proposal, ...rest],
        }
      : { kind: "adopted", alternative, published: [first, ...others], skipped: [] };
  });

  const adopt = Effect.fn("Alternatives.adopt")(function* (
    id: string,
    input: {
      readonly expectedRevision: number;
      readonly resolutions: ReadonlyArray<AdoptionResolution>;
    },
    by: Writer,
  ) {
    const head = yield* loadHead(id);
    if (input.expectedRevision !== head.latest)
      return yield* refused(
        "alternative.stale",
        409,
        `Alternative '${head.name}' is at revision ${head.latest}, not ${input.expectedRevision}`,
      );
    const chosen = yield* view(head, yield* loadRevision(head, head.latest));
    if (chosen.gaps.length > 0)
      return yield* refused(
        "alternative.gap",
        409,
        `Alternative '${head.name}' has unreadable Work`,
      );
    // Live Work that moves between the comparison and the publication fails the whole publication
    // (`work.stale`), never part of it; compare again against the newer live Work.
    for (let attempt = 1; ; attempt++) {
      const outcome = yield* adoptOnce(head, chosen, input.resolutions, by).pipe(
        Effect.map((value) => ({ value }) as const),
        Effect.catchIf(
          (error) => error.problem === "work.stale" && attempt < ADOPT_ATTEMPTS,
          () => Effect.succeed(null),
        ),
      );
      if (!outcome) continue;
      const result: AdoptResult = outcome.value;
      if (result.kind === "adopted" || result.kind === "adopted-with-skips") {
        const atMs = yield* Clock.currentTimeMillis;
        // Provenance only: the publication above already committed and stands either way.
        yield* authority
          .tx("alternative.adopted", (tx) => {
            const seq = between(tx, NS_ADOPT, id).length;
            insert(tx, NS_ADOPT, revKey(id, seq), {
              revision: chosen.revision,
              atMs,
              kind: result.kind,
              published: result.published,
              skipped: result.skipped,
            });
            moved(tx, head.document, atMs);
          })
          .pipe(Effect.ignore);
      }
      return result;
    }
  });

  const readings = Effect.fn("Alternatives.readings")(function* (id: string, revision?: number) {
    const head = yield* loadHead(id);
    const rev = yield* loadRevision(head, revision ?? head.latest);
    const out: ReadingEvidence[] = [];
    for (const evidence of rev.evidence) {
      if (evidence.kind !== "schedule-reading") continue;
      const found = yield* fetch(evidence.sha256);
      if (found.kind === "verified") out.push({ id: evidence.id, bytes: found.bytes });
    }
    return out;
  });

  return DesignAlternatives.of({ fork, list, get, revise, adopt, readings });
});

/** Alternatives over the host's History, Work owners and durable bytes. */
export const designAlternativesLayer: Layer.Layer<
  DesignAlternatives,
  never,
  AuthorityDb | BlobStore | CheckpointHistory | FactClock | WorkRoutes | WorkWrite
> = Layer.effect(DesignAlternatives, makeDesignAlternatives);
