/**
 * Desktop read door adapter over `@pe/host-core` `ReadDoor` (ADR 0072, ADR 0075).
 *
 * Serves `POST /pe/reads/value`. The shared History header parser names this side: a viewed
 * point's saved side, or live (no point, or Compare `now`). `ReadDoor` resolves a saved side
 * through the one `DesignSelectionResolver`; this adapter never matches saved answers itself.
 */
import {
  documentKeySchema,
  executionTargetSchema,
  historyPoseSchema,
  statelessReadRequest,
  type DocumentKey,
  type StatelessRead,
  type WorkAuthor,
} from "@pe/host-contracts/agent";
import { CheckpointHistory, ReadDoor, Refused, RequestIdentity } from "@pe/host-core";
import { historyHeaders, pointSelection, type HeaderBag } from "@pe/host-core/selection";
import { InvalidRead } from "../http-problems.ts";
import { Effect } from "effect";
import { z } from "zod";
import { keepHistoryPose, localHistory } from "./history-routes.ts";
import { withTimelineCaller } from "./work-timeline.ts";

const HISTORY_PAGE_HEADER = "x-pe-history-page";

const headerValue = (headers: HeaderBag | undefined, name: string): string | null => {
  if (!headers) return null;
  const value = headers instanceof Headers ? headers.get(name) : headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? null;
};

const documentKeyOfArgs = (args: unknown): DocumentKey | null => {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  const raw = record.target ?? record.document;
  const target = executionTargetSchema.safeParse(raw);
  const candidate = target.success && target.data.kind === "document" ? target.data.key : raw;
  const parsed = documentKeySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
};

const workAuthorForCaller = (callerKind: string): WorkAuthor | null =>
  callerKind === "pea" ? "pea" : callerKind === "human" ? "human" : null;

const mapRefused = (error: Refused): InvalidRead =>
  new InvalidRead({
    message: error.message,
    status: error.status,
    problem: error.problem,
  });

/**
 * Evaluate one `POST /pe/reads/value` request through `@pe/host-core` `ReadDoor`.
 * - A viewed point (local History only) reads its saved side: `ReadDoor.value({ ..., selection })`.
 *   A read naming no document has no saved side at any point.
 * - Live, and Compare `now`, evaluate live.
 * - When `x-pe-history-page` carries a valid Page pose on a live document read, keeps it off-path.
 */
export const serveReadDoorValue = Effect.fn("Reads.serveValue")(function* (
  readDoor: ReadDoor["Service"],
  history: CheckpointHistory["Service"] | undefined,
  rawRequest: unknown,
  headers?: HeaderBag,
): Effect.fn.Return<StatelessRead, InvalidRead, RequestIdentity> {
  const parsed = statelessReadRequest.safeParse(rawRequest);
  if (!parsed.success) {
    return yield* new InvalidRead({
      message: z.prettifyError(parsed.error),
      status: 400,
      problem: "read.input",
    });
  }

  const identity = yield* RequestIdentity;
  const args = yield* Effect.try({
    try: () =>
      withTimelineCaller(
        parsed.data.read,
        parsed.data.args,
        workAuthorForCaller(identity.caller.kind),
      ),
    catch: (error) =>
      new InvalidRead({
        message: error instanceof Error ? error.message : String(error),
        status: 400,
        problem: "read.input",
      }),
  });

  const held = historyHeaders(headers);
  const docKey = documentKeyOfArgs(args);
  if (held.point !== null && !held.compare) {
    yield* localHistory(identity.caller);
    const selection = docKey ? pointSelection(held, docKey) : null;
    if (!selection)
      return yield* new InvalidRead({
        message: `History point '${held.point}' saves no answer for '${parsed.data.read}'.`,
        status: 409,
        problem: "history.unavailable",
      });
    return yield* readDoor
      .value({ read: parsed.data.read, args, selection })
      .pipe(Effect.mapError(mapRefused));
  }

  const answer = yield* readDoor
    .value({ read: parsed.data.read, args })
    .pipe(Effect.mapError(mapRefused));

  if (history) {
    const rawPose = headerValue(headers, HISTORY_PAGE_HEADER);
    if (docKey && rawPose) {
      const parsedPose = yield* Effect.sync(() => {
        try {
          return historyPoseSchema.safeParse(JSON.parse(decodeURIComponent(rawPose)));
        } catch {
          return { success: false as const };
        }
      });
      if (parsedPose.success) {
        yield* keepHistoryPose(history, docKey, parsedPose.data);
      }
    }
  }

  return answer;
});
