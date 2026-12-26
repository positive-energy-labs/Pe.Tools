import {
  TURN_ELEMENT_NAMES_LIMIT,
  TURN_ELEMENT_NAME_MAX_LENGTH,
  TURN_ELEMENT_UNIQUE_ID_MAX_LENGTH,
  sameOpenFence,
  turnElementNameSchema,
  turnElementNamesObservationSchema,
  turnElementNamesRequestSchema,
  turnElementNamesSnapshotSchema,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import { ActionJournal, AuthorityDb } from "@pe/host-core";
import { z } from "zod";
import { receiptSchema } from "./host-facts.ts";

import type { RevitDetailElements } from "@pe/host-contracts/generated";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, eq, like, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";

export type TurnElementNamesRequest = z.infer<typeof turnElementNamesRequestSchema>;

type TurnElementNamesSnapshot = z.infer<typeof turnElementNamesSnapshotSchema>;

type TurnElementName = z.infer<typeof turnElementNameSchema>;

export type TurnElementNamesObservation = z.infer<typeof turnElementNamesObservationSchema>;

const TURN_ELEMENT_NAMES_OPERATION = "revit.detail.elements";

export type TurnElementNamesNativeRead<E, R> = (
  operation: typeof TURN_ELEMENT_NAMES_OPERATION,
  request: RevitDetailElements.Req.Request,
  target: Readonly<DocumentActTarget>,
) => Effect.Effect<{ value: unknown; target?: { ranOn?: DocumentActTarget | null } }, E, R>;

const nativeNamesSchema = z.object({
  queryKind: z.literal("ElementReferences"),
  requestedElementCount: z.number().int().nonnegative(),
  resolvedElementCount: z.number().int().nonnegative(),
  entries: z
    .array(
      z.object({
        elementId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        elementUniqueId: z.string().min(1).max(TURN_ELEMENT_UNIQUE_ID_MAX_LENGTH),
        name: z.string().max(TURN_ELEMENT_NAME_MAX_LENGTH),
        effectiveIdentity: z.string().max(TURN_ELEMENT_NAME_MAX_LENGTH).optional(),
      }),
    )
    .max(TURN_ELEMENT_NAMES_LIMIT),
  issues: z
    .array(z.object({ code: z.string(), severity: z.enum(["Info", "Warning", "Error"]) }))
    .max(TURN_ELEMENT_NAMES_LIMIT),
});
const targetKey = (target: DocumentActTarget) =>
  JSON.stringify([
    target.key,
    target.fence.incarnationId,
    target.fence.openId,
    target.fence.keyEpoch,
  ]);
const readTurnElementNames = Effect.fn("TurnElementNames.resolve")(function* <E, R>(
  snapshot: TurnElementNamesSnapshot,
  request: TurnElementNamesRequest,
  readNative: TurnElementNamesNativeRead<E, R>,
) {
  const entries = new Map<number, TurnElementName>();
  const ids = [...new Set(request.ids)];
  const targets = [
    ...new Map(snapshot.targets.map((target) => [targetKey(target), target])).values(),
  ];
  const unresolved = (reason: Extract<TurnElementName, { state: "unresolved" }>["reason"]) => {
    for (const elementId of ids) entries.set(elementId, { state: "unresolved", elementId, reason });
  };
  if (!snapshot.complete) unresolved("evidence-incomplete");
  else if (!targets.length) unresolved("no-targets");
  else if (ids.length) {
    const batches = yield* Effect.forEach(
      targets,
      (target) =>
        readNative(
          TURN_ELEMENT_NAMES_OPERATION,
          { query: { kind: "ElementReferences", elementIds: [...ids] } },
          Object.freeze({ key: target.key, fence: target.fence }),
        ).pipe(
          Effect.map((answer) => {
            const ranOn = answer.target?.ranOn;
            if (!ranOn || ranOn.key !== target.key || !sameOpenFence(ranOn.fence, target.fence))
              return null;
            const value = nativeNamesSchema.safeParse(answer.value).data;
            if (
              !value ||
              value.requestedElementCount !== ids.length ||
              value.resolvedElementCount !== value.entries.length ||
              value.issues.some((issue) => issue.code !== "ElementContextElementIdNotFound")
            )
              return null;
            const seen = new Set<number>();
            for (const entry of value.entries) {
              if (!ids.includes(entry.elementId) || seen.has(entry.elementId)) return null;
              seen.add(entry.elementId);
            }
            return { target, entries: value.entries };
          }),
          Effect.catch(() => Effect.succeed(null)),
        ),
      { concurrency: 8 },
    );
    if (batches.some((batch) => batch === null)) unresolved("read-unavailable");
    else
      for (const elementId of ids) {
        const hits = batches.flatMap((batch) =>
          batch!.entries
            .filter((entry) => entry.elementId === elementId)
            .map((entry) => ({ ...entry, target: batch!.target })),
        );
        const hit = hits[0];
        const label = hit?.effectiveIdentity?.trim() || hit?.name.trim() || "";
        entries.set(
          elementId,
          hits.length > 1
            ? { state: "ambiguous", elementId }
            : hit && label
              ? {
                  state: "resolved",
                  elementId,
                  target: hit.target,
                  uniqueId: hit.elementUniqueId,
                  name: label,
                }
              : { state: "unresolved", elementId, reason: "missing" },
        );
      }
  }
  return turnElementNamesObservationSchema.parse({
    snapshot,
    observedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    entries: [...entries.values()],
  });
});

export const readJournalTurnElementNames = Effect.fn("TurnElementNames.read")(function* <E, R>(
  input: TurnElementNamesRequest,
  readNative: TurnElementNamesNativeRead<E, R>,
  liveTargets?: () => Effect.Effect<readonly DocumentActTarget[], E, R>,
) {
  const request = turnElementNamesRequestSchema.parse(input);
  const journal = yield* ActionJournal;
  const db = yield* AuthorityDb;
  const { command, hostFact } = peDbSchema;
  const collectForScope = (scope: "turn" | "thread") =>
    Effect.gen(function* () {
      const run = `${request.thread}:${request.turnId}`;
      const runPrefix = `${request.thread}:%`;
      const { actionIds, reads } = yield* db.read((tx) => ({
        actionIds: tx
          .select({ id: command.id })
          .from(command)
          .where(scope === "turn" ? eq(command.runRef, run) : like(command.runRef, runPrefix))
          .orderBy(command.firstSeq)
          .all(),
        reads: tx
          .select({ json: hostFact.payloadJson })
          .from(hostFact)
          .where(
            and(
              eq(hostFact.kind, "receipt"),
              scope === "turn" ? eq(hostFact.runRef, run) : like(hostFact.runRef, runPrefix),
              eq(
                sql<string>`json_extract(${hostFact.payloadJson}, '$.body.kind')`,
                "document-read",
              ),
            ),
          )
          .orderBy(hostFact.seq)
          .all(),
      }));
      const found = new Map<string, DocumentActTarget>();
      for (const { json } of reads) {
        const body = receiptSchema.safeParse(JSON.parse(json)).data?.body;
        if (
          body?.kind === "document-read" &&
          body.run.thread === request.thread &&
          (scope === "thread" || body.run.turn === request.turnId)
        ) {
          found.set(targetKey(body.target), body.target);
        }
        if (found.size > 32) break;
      }
      for (const { id } of actionIds) {
        if (found.size > 32) break;
        const [action] = yield* journal.read({ id });
        if (
          action?.caller?.kind !== "pea" ||
          action.caller.run?.thread !== request.thread ||
          (scope === "turn" && action.caller.run.turn !== request.turnId) ||
          action.target.kind !== "document" ||
          !("fence" in action.target) ||
          !action.steps.some((step) => step.kind === "native" && step.state === "succeeded")
        )
          continue;
        const target = { key: action.target.key, fence: action.target.fence };
        found.set(targetKey(target), target);
      }
      return found;
    });
  let targets = yield* collectForScope("turn");
  if (targets.size === 0) targets = yield* collectForScope("thread");
  if (targets.size === 0 && liveTargets) {
    const openDocs = yield* liveTargets().pipe(Effect.catch(() => Effect.succeed([])));
    for (const target of openDocs) {
      targets.set(targetKey(target), target);
      if (targets.size > 32) break;
    }
  }
  return yield* readTurnElementNames(
    turnElementNamesSnapshotSchema.parse({
      thread: request.thread,
      turnId: request.turnId,
      targets: [...targets.values()].slice(0, 32),
      complete: targets.size <= 32,
    }),
    request,
    readNative,
  );
});
