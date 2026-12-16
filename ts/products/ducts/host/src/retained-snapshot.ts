import type { DuctSnapshot } from "@pe/ducts-domain/types";
import {
  canonicalRouteInput,
  documentBasisSchema,
  documentChangeSpanSchema,
  nativeReadValue,
  type DocumentBasisRef,
  type DocumentKey,
  type NativeValue,
} from "@pe/host-contracts/agent";
import type { DuctsSnapshotWalk } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  HeavyReadCache,
  RevitRead,
  resolveOpenDocument,
  type Refused,
  type FeedDeps,
  type RequestIdentity,
} from "@pe/host-core";
import { cacheKey, HEAVY_READ_KINDS, jsonCacheCodec } from "@pe/host-core/cache";
import { Effect, Option } from "effect";
import { z } from "zod";

type Request = DuctsSnapshotWalk.Req.Request;
type Selector = NonNullable<Request["selector"]>;
export const snapshotProvenance = z.object({
  reuse: z.object({ from: documentBasisSchema }).optional(),
});
type Reading = NativeValue<"ducts.snapshot.walk"> & z.infer<typeof snapshotProvenance>;

/** Health issues describe the model. Incomplete acquisition describes the reading itself. */
function complete(body: DuctSnapshot, selector: Selector): boolean {
  const { reach, walk } = body;
  if (
    body.storeError != null ||
    body.parameterCohorts?.some((group) => !group.complete) ||
    (reach && (!reach.complete || reach.unreadPeers.length)) ||
    (walk && (walk.truncated || walk.unreadPeers.length))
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
    default:
      return false;
  }
}

const checkOp = "revit.matrix.loaded-families";

/**
 * The roster only proposes a lookup key. Check runs ChangesSince on Revit's API thread
 * without collecting families. Even an Unaffected edit can change ducts, so both ends
 * of the witnessed interval must name the exact same cache entry.
 */
export const retainedSnapshot = Effect.fn("Ducts.retainedSnapshot")(function* (
  key: DocumentKey,
  request: Request & { selector: Selector },
): Effect.fn.Return<Reading, Refused, RevitRead | HeavyReadCache | FeedDeps | RequestIdentity> {
  const revit = yield* RevitRead;
  const cache = yield* HeavyReadCache;
  const { openDoc } = yield* resolveOpenDocument({ kind: "document", key });
  const target = { kind: "document" as const, ...openDoc.act };
  const op = request.selector.kind === "roster" ? "ducts.snapshot.roster" : "ducts.snapshot.walk";
  const acquire = revit.native(op, { via: null, role: "acquire", target, request });
  const basis = documentBasisSchema.safeParse({
    ...openDoc.act,
    source: openDoc.source,
    revision: openDoc.changeRevision,
  });
  const { connection } = openDoc;
  if (!connection || !basis.success) return yield* acquire;
  const since = basis.data;
  const at = (basis: DocumentBasisRef) =>
    cacheKey(
      HEAVY_READ_KINDS.ductsRetained,
      key,
      canonicalRouteInput([basis, connection, op, request]),
    );
  const entry = at(since);
  const unchanged = Effect.gen(function* () {
    const result = yield* revit
      .native(checkOp, {
        via: null,
        role: "validate",
        target,
        // The matrix door requires a nonempty category even for its history-only phase.
        request: { phase: "Check", since, filter: { categoryNames: ["Mechanical Equipment"] } },
      })
      .pipe(Effect.option);
    if (Option.isNone(result)) return false;
    const answer = nativeResponseSchema(checkOp).safeParse(result.value.body).data;
    if (answer?.relevance?.verdict !== "Unaffected" || answer.issues.length) return false;
    const span = documentChangeSpanSchema.safeParse(answer.relevance.span);
    if (
      !span.success ||
      at(span.data.before).digest !== entry.digest ||
      at(span.data.after).digest !== entry.digest
    )
      return false;
    return (yield* revit.documents).some(
      (doc) => doc.act.key === key && doc.connection === connection,
    );
  });

  const schema = nativeReadValue(op);
  const codec = jsonCacheCodec((raw) => schema.parse(raw));
  const held = Option.getOrUndefined(yield* cache.get(entry, codec))?.value;
  if (held?.version && complete(held.body, request.selector)) {
    if (yield* unchanged) return { ...held, reuse: { from: since } };
    return yield* acquire;
  }
  // The dispatch version is stamped *before* execution. Settle after acquisition too,
  // so an edit overtaking the walk cannot publish its bytes under the earlier basis.
  const fresh = yield* acquire;
  const decoded = schema.safeParse(fresh);
  if (
    decoded.success &&
    decoded.data.version &&
    complete(decoded.data.body, request.selector) &&
    (yield* unchanged)
  ) {
    yield* cache.put(entry, codec, decoded.data).pipe(Effect.ignore);
  }
  return fresh;
});
