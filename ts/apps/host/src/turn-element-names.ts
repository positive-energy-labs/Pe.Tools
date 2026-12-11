import type { ActionJournal } from "./action-journal.ts";
import type { RevitDetailElements } from "@pe/host-contracts/generated";
import { z } from "zod";
import {
  sameOpenFence,
  type DocumentActTarget,
  TURN_ELEMENT_NAMES_LIMIT,
  TURN_ELEMENT_NAME_MAX_LENGTH,
  TURN_ELEMENT_UNIQUE_ID_MAX_LENGTH,
  turnElementNamesObservationSchema,
  turnElementNamesRequestSchema,
  turnElementNamesSnapshotSchema,
  type TurnElementName,
  type TurnElementNamesObservation,
  type TurnElementNamesRequest,
  type TurnElementNamesSnapshot,
} from "@pe/host-contracts/agent";

const TURN_ELEMENT_NAMES_OPERATION = "revit.detail.elements";

/** Dispatch this read to the exact evidenced lifetime. Fail closed on closure or replacement. */
export type TurnElementNamesNativeRead = (
  operation: typeof TURN_ELEMENT_NAMES_OPERATION,
  request: RevitDetailElements.Req.Request,
  target: Readonly<DocumentActTarget>,
) => Promise<{ value: unknown; target?: { ranOn?: DocumentActTarget | null } }>;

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
const snapshotKey = (snapshot: TurnElementNamesSnapshot) =>
  JSON.stringify([
    snapshot.thread,
    snapshot.turnId,
    snapshot.complete,
    [...new Set(snapshot.targets.map(targetKey))].sort(),
  ]);

/** Resolve new IDs within the exact lifetimes evidenced for this turn. */
export async function readTurnElementNames(
  evidence: TurnElementNamesSnapshot,
  input: TurnElementNamesRequest,
  readNative: TurnElementNamesNativeRead,
  previous?: TurnElementNamesObservation,
): Promise<TurnElementNamesObservation> {
  // Parsing copies caller-owned objects before the first await, including the document evidence.
  const snapshot = turnElementNamesSnapshotSchema.parse(evidence);
  const request = turnElementNamesRequestSchema.parse(input);
  if (request.thread !== snapshot.thread || request.turnId !== snapshot.turnId)
    throw new Error("Element names must use this turn's document evidence");
  const prior = previous ? turnElementNamesObservationSchema.parse(previous) : undefined;
  if (prior && snapshotKey(prior.snapshot) !== snapshotKey(snapshot))
    throw new Error("Element name observations cannot be rebound to another turn or document");
  const entries = new Map<number, TurnElementName>();
  for (const entry of prior?.entries ?? []) {
    if (entries.has(entry.elementId)) throw new Error("Duplicate retained element name");
    if (
      entry.state === "resolved" &&
      !snapshot.targets.some((target) => targetKey(target) === targetKey(entry.target))
    )
      throw new Error("Retained element name is outside the turn's targets");
    entries.set(entry.elementId, entry);
  }
  const ids = [...new Set(request.ids)].filter((id) => !entries.has(id));
  if (entries.size + ids.length > TURN_ELEMENT_NAMES_LIMIT)
    throw new Error(`A turn can resolve at most ${TURN_ELEMENT_NAMES_LIMIT} unique element ids`);
  const targets = [
    ...new Map(snapshot.targets.map((target) => [targetKey(target), target])).values(),
  ];
  const unresolved = (reason: Extract<TurnElementName, { state: "unresolved" }>["reason"]) => {
    for (const elementId of ids) entries.set(elementId, { state: "unresolved", elementId, reason });
  };
  if (!snapshot.complete) unresolved("evidence-incomplete");
  else if (!targets.length) unresolved("no-targets");
  else if (ids.length) {
    const batches = await Promise.all(
      targets.map(async (target) => {
        try {
          const answer = await readNative(
            TURN_ELEMENT_NAMES_OPERATION,
            { query: { kind: "ElementReferences", elementIds: [...ids] } },
            Object.freeze({ key: target.key, fence: target.fence }),
          );
          const ranOn = answer.target?.ranOn;
          if (!ranOn || ranOn.key !== target.key || !sameOpenFence(ranOn.fence, target.fence))
            throw new Error("Native element read did not confirm the exact document lifetime");
          const value = nativeNamesSchema.parse(answer.value);
          if (
            value.requestedElementCount !== ids.length ||
            value.resolvedElementCount !== value.entries.length ||
            value.issues.some((issue) => issue.code !== "ElementContextElementIdNotFound")
          )
            throw new Error("Native element read could not establish a complete census");
          const seen = new Set<number>();
          for (const entry of value.entries) {
            if (!ids.includes(entry.elementId) || seen.has(entry.elementId))
              throw new Error("Native element read returned an unexpected or duplicate id");
            seen.add(entry.elementId);
          }
          return { target, entries: value.entries };
        } catch (error) {
          console.warn("ts/apps/host/src/turn-element-names.ts: fallback after failure", error);
          return null;
        }
      }),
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
  return { snapshot, observedAt: new Date().toISOString(), entries: [...entries.values()] };
}

/** Only the turn's confirmed native reads and dispatched document actions can name a lifetime. */
export async function readJournalTurnElementNames(
  journal: Pick<ActionJournal, "turnReceipts">,
  request: TurnElementNamesRequest,
  readNative: TurnElementNamesNativeRead,
): Promise<TurnElementNamesObservation> {
  const receipts = await journal.turnReceipts(request.thread, request.turnId);
  const targets = new Map<string, DocumentActTarget>();
  for (const { body } of receipts) {
    const target =
      body.kind === "document-read"
        ? body.target
        : body.kind === "action" &&
            body.value.target.kind === "document" &&
            "fence" in body.value.target &&
            body.value.steps.some((step) => step.kind === "native" && step.state === "succeeded")
          ? { key: body.value.target.key, fence: body.value.target.fence }
          : null;
    if (target) targets.set(targetKey(target), target);
  }
  return readTurnElementNames(
    {
      thread: request.thread,
      turnId: request.turnId,
      targets: [...targets.values()].slice(0, 32),
      complete: targets.size <= 32,
    },
    request,
    readNative,
  );
}
