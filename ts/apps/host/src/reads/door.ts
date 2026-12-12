/**
 * Desktop read door adapter over `@pe/host-core` `ReadDoor` and `CheckpointHistory` (ADR 0072).
 *
 * Serves `POST /pe/reads/value` for live reads, `?at=` read-only historical views, and
 * compare-now (`x-pe-history-compare: now`) directly through `@pe/host-core`'s single `ReadDoor`
 * (flight dedupe, fiber-scoped `FeedDeps`, `FactClock` drift fencing, and off-path checkpoint
 * keeping), with zero legacy evaluator/clock duplication.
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
import { HISTORY_READ_ONLY_HEADER } from "@pe/host-core/history";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { Effect } from "effect";
import { z } from "zod";
import { keepHistoryPose, localHistory } from "./history-routes.ts";
import { withTimelineCaller } from "./work-timeline.ts";

const HISTORY_COMPARE_HEADER = "x-pe-history-compare";
const HISTORY_PAGE_HEADER = "x-pe-history-page";

const headerValue = (
  headers: Headers | Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | null => {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()] ?? null;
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
 * Evaluate one `POST /pe/reads/value` request through `@pe/host-core` `ReadDoor` + `CheckpointHistory`.
 * - Live reads delegate directly to `ReadDoor.value({ read, args })`.
 * - Historical views (`x-pe-history-point` without `x-pe-history-compare: now`) enforce local
 *   history admission and read strictly from `CheckpointHistory` via `ReadDoor.value({ ..., at })`.
 * - Compare-now (`x-pe-history-compare: now`) evaluates live via `ReadDoor.value({ read, args })`.
 * - When `x-pe-history-page` carries a valid Page pose on a live document read, keeps it off-path.
 */
export const serveReadDoorValue = Effect.fn("Reads.serveValue")(function* (
  readDoor: ReadDoor["Service"],
  history: CheckpointHistory["Service"] | undefined,
  rawRequest: unknown,
  headers?: Headers | Readonly<Record<string, string | undefined>>,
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

  const atHeader = headerValue(headers, HISTORY_READ_ONLY_HEADER);
  const compareHeader = headerValue(headers, HISTORY_COMPARE_HEADER);
  const useSavedPoint = Boolean(atHeader && compareHeader !== "now");

  if (useSavedPoint && atHeader) {
    yield* localHistory(identity.caller);
    return yield* readDoor
      .value({ read: parsed.data.read, args, at: atHeader })
      .pipe(Effect.mapError(mapRefused));
  }

  const answer = yield* readDoor
    .value({ read: parsed.data.read, args })
    .pipe(Effect.mapError(mapRefused));

  if (history) {
    const docKey = documentKeyOfArgs(args);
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
