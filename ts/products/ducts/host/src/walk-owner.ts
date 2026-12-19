import { DUCTS_DEFAULT_CRITERIA } from "@pe/ducts-contract/duct-inputs";
import { toCapture, type Capture } from "@pe/ducts-domain/capture";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import {
  canonicalRouteInput,
  documentBasisSchema,
  documentChangeSpanSchema,
  nativeReadValue,
  sameOpenFence,
  type DocumentBasisRef,
  type DocumentKey,
  type ExecutionTarget,
  type NativeValue,
} from "@pe/host-contracts/agent";
import type { DuctsSnapshotWalk } from "@pe/host-contracts/generated";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  HeavyReadCache,
  RevitRead,
  resolveOpenDocument,
  type FeedDeps,
  type Refused,
  type RequestIdentity,
} from "@pe/host-core";
import { cacheKey, HEAVY_READ_KINDS, jsonCacheCodec } from "@pe/host-core/cache";
import { Effect, Option } from "effect";
import { z } from "zod";

type Request = DuctsSnapshotWalk.Req.Request;
type Selector = NonNullable<Request["selector"]>;
export type WalkRequest = Request & { selector: Selector };
type WalkExtractionRole = "acquire" | "join" | "beyond";
type WalkAcquisitionCounters = {
  readonly validations: number;
  readonly extractions: number;
};

export const snapshotProvenance = z.object({
  reuse: z
    .object({
      from: documentBasisSchema,
      through: documentChangeSpanSchema.optional(),
      verdict: z.literal("Unaffected").optional(),
    })
    .optional(),
});

export type WalkReading = Omit<NativeValue<"ducts.snapshot.walk">, "body"> &
  z.infer<typeof snapshotProvenance> & {
    readonly body: Capture<DuctSnapshot>;
    readonly walkOwnerKey: string;
    readonly basis?: DocumentBasisRef;
    readonly counters: WalkAcquisitionCounters;
  };

const CHECK_OP = "revit.context.document-changes";
const DEFAULT_CANDIDATE_BOX_IN = DUCTS_DEFAULT_CRITERIA.healBoxIn;

/** Health issues describe the model. Incomplete acquisition describes the reading itself. */
function isCompleteReading(body: DuctSnapshot, selector: Selector): boolean {
  const { reach, walk } = body;
  if (
    body.storeError != null ||
    body.parameterCohorts?.some((group) => !group.complete) ||
    (reach && (!reach.complete || reach.uncoveredPeers.length)) ||
    (walk && (walk.truncated || walk.uncoveredPeers.length))
  )
    return false;
  switch (selector.kind) {
    case "roster":
      return true;
    case "from":
      return walk != null && walk.startId === selector.unitId;
    case "systems":
      return (
        reach != null &&
        !!selector.systemIds?.length &&
        selector.systemIds.every((id) => body.systems.some((system) => system.id === id))
      );
    case "ids":
      return !!selector.ids?.length;
    default:
      return false;
  }
}

function normalizeSlots(slots: Request["slots"]): Record<string, string> | null {
  if (!slots) return null;
  const entries = Object.entries(slots)
    .filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function normalizeSelector(selector: Selector): Record<string, unknown> {
  switch (selector.kind) {
    case "roster":
      return { kind: "roster" };
    case "from":
      return {
        kind: "from",
        unitId: selector.unitId,
        portIndex: selector.portIndex ?? null,
        maxHops: selector.maxHops ?? null,
        candidateBoxIn: selector.candidateBoxIn ?? DEFAULT_CANDIDATE_BOX_IN,
      };
    case "systems":
      return {
        kind: "systems",
        systemIds: [...new Set(selector.systemIds ?? [])].sort((a, b) => a - b),
        candidateBoxIn: selector.candidateBoxIn ?? DEFAULT_CANDIDATE_BOX_IN,
      };
    case "ids":
      return {
        kind: "ids",
        ids: [...new Set(selector.ids ?? [])].sort((a, b) => a - b),
      };
    default:
      return selector as Record<string, unknown>;
  }
}

/**
 * Canonical walk identity shared across Fans, Duct Systems, and core Ducts reads.
 * Normalizes default search bounds, empty/null slots, and sorted id sets so equivalent walks
 * across engineering criteria and product surfaces resolve to one cache slot.
 */
export function walkOwnerKey(request: WalkRequest): string {
  const op = request.selector.kind === "roster" ? "ducts.snapshot.roster" : "ducts.snapshot.walk";
  return canonicalRouteInput({
    op,
    selector: normalizeSelector(request.selector),
    slots: normalizeSlots(request.slots),
    labelParameter: request.labelParameter ?? null,
  });
}

const retainedWalkEntrySchema = <Op extends "ducts.snapshot.roster" | "ducts.snapshot.walk">(
  op: Op,
) =>
  z.object({
    basis: documentBasisSchema,
    walkOwnerKey: z.string().min(1),
    reading: nativeReadValue(op),
  });

/**
 * Live uncached acquisition strictly for write preparation (P-065 / ADR 0075: a dated or cached
 * observation never authorizes a model write). Keeps native `ducts.snapshot.*` dispatch inside
 * this single module with zero duplicate call sites across the product.
 */
export const acquireFreshDuctWalk = Effect.fn("Ducts.acquireFreshWalk")(function* (
  target: ExecutionTarget,
  request: WalkRequest,
  role: WalkExtractionRole = "acquire",
): Effect.fn.Return<
  Omit<NativeValue<"ducts.snapshot.walk">, "body"> & { readonly body: Capture<DuctSnapshot> },
  Refused,
  RevitRead | FeedDeps | RequestIdentity
> {
  const revit = yield* RevitRead;
  const op = request.selector.kind === "roster" ? "ducts.snapshot.roster" : "ducts.snapshot.walk";
  const parsed = nativeRequestSchema(op).parse(request);
  const fresh = yield* revit.native(op, { via: null, role, target, request: parsed });
  return { ...fresh, body: toCapture(fresh.body) };
});

/**
 * Single shared walk-acquisition owner for Fans and Duct Systems (J7).
 *
 * - Keys reusable cache slots by `(connection, walkOwnerKey)` and stores the exact SDK `basis`
 *   at which the reading was extracted, so unrelated edits can validate and reuse without re-extraction.
 * - Counts validation calls (`role: "validate"`, `revit.context.document-changes` with `domain: "Ducts"`)
 *   strictly separately from extraction calls (`role: "acquire" | "join" | "beyond"`).
 * - Forces a fresh extraction on any relevant edit (`Affected`), missing/opaque interval (`Unknown`),
 *   refusal, incomplete reading, or opening/lineage change.
 */
export const acquireDuctWalk = Effect.fn("Ducts.acquireWalk")(function* (
  key: DocumentKey,
  request: WalkRequest,
  options?: { readonly role?: WalkExtractionRole },
): Effect.fn.Return<WalkReading, Refused, RevitRead | HeavyReadCache | FeedDeps | RequestIdentity> {
  const revit = yield* RevitRead;
  const cache = yield* HeavyReadCache;
  const { openDoc } = yield* resolveOpenDocument({ kind: "document", key });
  const target = { kind: "document" as const, ...openDoc.act };
  const op = request.selector.kind === "roster" ? "ducts.snapshot.roster" : "ducts.snapshot.walk";
  const role = options?.role ?? "acquire";
  const ownerKey = walkOwnerKey(request);

  let validations = 0;
  let extractions = 0;

  const extract = () =>
    Effect.suspend(() => {
      extractions += 1;
      return revit.native(op, { via: null, role, target, request });
    });

  const basisParsed = documentBasisSchema.safeParse({
    ...openDoc.act,
    source: openDoc.source,
    revision: openDoc.changeRevision,
  });
  const { connection } = openDoc;
  if (!connection || !basisParsed.success) {
    const fresh = yield* extract();
    return {
      ...fresh,
      body: toCapture(fresh.body),
      walkOwnerKey: ownerKey,
      counters: { validations, extractions },
    };
  }
  const currentBasis = basisParsed.data;
  const entry = cacheKey(
    HEAVY_READ_KINDS.ductsRetained,
    key,
    canonicalRouteInput([connection, ownerKey]),
  );

  const validateSince = (since: DocumentBasisRef) =>
    Effect.gen(function* () {
      validations += 1;
      const result = yield* revit
        .native(CHECK_OP, {
          via: null,
          role: "validate",
          target,
          request: { since, domain: "Ducts" },
        })
        .pipe(Effect.option);
      if (Option.isNone(result)) return null;
      const answer = nativeResponseSchema(CHECK_OP).safeParse(result.value.body).data;
      if (!answer) return null;
      const reusable =
        answer.verdict != null ? answer.verdict === "Unaffected" : answer.unchanged === true;
      if (!reusable) return null;
      const connected = (yield* revit.documents).some(
        (doc) => doc.act.key === key && doc.connection === connection,
      );
      if (!connected) return null;
      const parsedSpan = answer.span
        ? documentChangeSpanSchema.safeParse(answer.span).data
        : undefined;
      return {
        span: parsedSpan,
        after: parsedSpan?.after ?? since,
      };
    });

  const entrySchema = retainedWalkEntrySchema(op);
  const codec = jsonCacheCodec((raw) => entrySchema.parse(raw));
  const held = Option.getOrUndefined(yield* cache.get(entry, codec))?.value;

  if (
    held &&
    held.reading.version &&
    held.basis.key === currentBasis.key &&
    held.basis.source === currentBasis.source &&
    sameOpenFence(held.basis.fence, currentBasis.fence) &&
    isCompleteReading(held.reading.body, request.selector)
  ) {
    const validated = yield* validateSince(held.basis);
    if (validated) {
      return {
        ...held.reading,
        body: toCapture(held.reading.body),
        walkOwnerKey: ownerKey,
        basis: validated.after,
        reuse: {
          from: held.basis,
          ...(validated.span ? { through: validated.span } : {}),
          verdict: "Unaffected" as const,
        },
        counters: { validations, extractions },
      };
    }
  }

  // The dispatch version is stamped *before* execution. Settle after extraction too,
  // so a relevant or opaque edit overtaking the walk cannot publish its bytes under the earlier basis.
  const fresh = yield* extract();
  const decoded = nativeReadValue(op).safeParse(fresh);
  if (
    decoded.success &&
    decoded.data.version &&
    isCompleteReading(decoded.data.body, request.selector)
  ) {
    const settled = yield* validateSince(currentBasis);
    if (settled) {
      const settledBasis =
        settled.after.key === currentBasis.key &&
        settled.after.source === currentBasis.source &&
        sameOpenFence(settled.after.fence, currentBasis.fence)
          ? settled.after
          : currentBasis;
      yield* cache
        .put(entry, codec, { basis: settledBasis, walkOwnerKey: ownerKey, reading: decoded.data })
        .pipe(Effect.ignore);
    }
  }
  return {
    ...fresh,
    body: toCapture(fresh.body),
    walkOwnerKey: ownerKey,
    basis: currentBasis,
    counters: { validations, extractions },
  };
});
