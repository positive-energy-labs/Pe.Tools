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
import { ActionJournal, AuthorityDb, Refused, RequestIdentity } from "@pe/host-core";
import { z } from "zod";
import { receiptSchema } from "./host-facts.ts";

import type { RevitDetailElements } from "@pe/host-contracts/generated";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, eq, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";

export type TurnElementNamesRequest = z.infer<typeof turnElementNamesRequestSchema>;

type TurnElementNamesSnapshot = z.infer<typeof turnElementNamesSnapshotSchema>;

type TurnElementName = z.infer<typeof turnElementNameSchema>;

export type TurnElementNamesObservation = z.infer<typeof turnElementNamesObservationSchema>;

const TURN_ELEMENT_NAMES_OPERATION = "revit.detail.elements";

/** Dispatch this read to the exact evidenced lifetime. Fail closed on closure or replacement. */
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
      }),
    )
    .max(TURN_ELEMENT_NAMES_LIMIT),
  issues: z
    .array(z.object({ code: z.string(), severity: z.enum(["Info", "Warning", "Error"]) }))
    .max(TURN_ELEMENT_NAMES_LIMIT),
});
// Join by key and exact opening.
const targetKey = (target: DocumentActTarget) =>
  JSON.stringify([
    target.key,
    target.fence.incarnationId,
    target.fence.openId,
    target.fence.keyEpoch,
  ]);
/** Resolve each ID only within the exact lifetimes evidenced for this turn. */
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
    // A failed document cannot prove absence. Do not turn a partial census into a unique hit.
    if (batches.some((batch) => batch === null)) unresolved("read-unavailable");
    else
      for (const elementId of ids) {
        const hits = batches.flatMap((batch) =>
          batch!.entries
            .filter((entry) => entry.elementId === elementId)
            .map((entry) => ({ ...entry, target: batch!.target })),
        );
        const hit = hits[0];
        entries.set(
          elementId,
          hits.length > 1
            ? { state: "ambiguous", elementId }
            : hit && hit.name.trim()
              ? {
                  state: "resolved",
                  elementId,
                  target: hit.target,
                  uniqueId: hit.elementUniqueId,
                  name: hit.name.trim(),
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

/** Only this caller's admitted turn and confirmed document actions/reads can name a lifetime. */
export const readJournalTurnElementNames = Effect.fn("TurnElementNames.read")(function* <E, R>(
  input: TurnElementNamesRequest,
  readNative: TurnElementNamesNativeRead<E, R>,
) {
  const request = turnElementNamesRequestSchema.parse(input);
  const identity = yield* RequestIdentity;
  const { caller } = identity;
  if (
    caller.kind !== "human" &&
    (caller.kind !== "pea" ||
      caller.run?.thread !== request.thread ||
      caller.run.turn !== request.turnId)
  ) {
    return yield* new Refused({
      problem: "turn.element-names-forbidden",
      message: "Only the person or this turn can read its document evidence.",
      status: 403,
    });
  }
  const journal = yield* ActionJournal;
  const db = yield* AuthorityDb;
  const { command, hostFact } = peDbSchema;
  const run = `${request.thread}:${request.turnId}`;
  const { actionIds, reads } = yield* db.read((tx) => ({
    actionIds: tx
      .select({ id: command.id })
      .from(command)
      .where(eq(command.runRef, run))
      .orderBy(command.firstSeq)
      .all(),
    reads: tx
      .select({ json: hostFact.payloadJson })
      .from(hostFact)
      .where(
        and(
          eq(hostFact.kind, "receipt"),
          eq(hostFact.runRef, run),
          eq(sql<string>`json_extract(${hostFact.payloadJson}, '$.body.kind')`, "document-read"),
        ),
      )
      .orderBy(hostFact.seq)
      .all(),
  }));
  const targets = new Map<string, DocumentActTarget>();
  for (const { json } of reads) {
    const body = receiptSchema.safeParse(JSON.parse(json)).data?.body;
    if (
      body?.kind === "document-read" &&
      body.run.thread === request.thread &&
      body.run.turn === request.turnId
    ) {
      targets.set(targetKey(body.target), body.target);
    }
    if (targets.size > 32) break;
  }
  for (const { id } of actionIds) {
    if (targets.size > 32) break;
    const [action] = yield* journal.read({ id });
    if (
      action?.caller?.kind !== "pea" ||
      action.caller.run?.thread !== request.thread ||
      action.caller.run.turn !== request.turnId ||
      action.target.kind !== "document" ||
      !("fence" in action.target) ||
      !action.steps.some((step) => step.kind === "native" && step.state === "succeeded")
    )
      continue;
    const target = { key: action.target.key, fence: action.target.fence };
    targets.set(targetKey(target), target);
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
