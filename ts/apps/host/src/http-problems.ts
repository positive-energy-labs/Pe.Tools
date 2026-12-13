import { Effect, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { Refusal } from "@pe/host-contracts/agent";

export class InvalidRead extends Schema.TaggedError<InvalidRead>()("InvalidRequest", {
  message: Schema.String,
  status: Schema.Number,
  problem: Schema.String,
  read: Schema.optionalKey(
    Schema.Struct({ seq: Schema.Number, deps: Schema.Array(Schema.String) }),
  ),
}) {}

/** Fields the HTTP adapter projects from failures raised by the individual doors. */
export type DoorFailure = {
  readonly _tag: keyof typeof handlers;
  readonly message: string;
  readonly status: number;
  readonly problem: string;
  readonly evidence?: unknown;
  readonly nativeOutcome?: unknown;
  readonly refusal?: Refusal;
  readonly read?: InvalidRead["read"];
};

const response = (failure: DoorFailure) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      {
        kind: failure._tag,
        message: failure.message,
        problem: failure.problem,
        status: failure.status,
        evidence: failure.evidence,
        nativeOutcome: failure.nativeOutcome,
        ...(failure._tag === "Refused" ? { refusal: failure.refusal } : {}),
        // A raced read's refusal carries its `{seq, deps}`, so the reader re-reads on their fact.
        ...("read" in failure && { read: failure.read }),
      },
      {
        status: failure.status,
        headers: {
          "content-type": "application/problem+json",
          ...(failure._tag === "ReadRetiring" || failure._tag === "ReadBusy"
            ? { "retry-after": "1" }
            : {}),
          ...(failure._tag === "Refused"
            ? { "x-pe-refusal": failure.refusal?.code ?? failure.problem }
            : [403, 404, 410].includes(failure.status)
              ? { "x-pe-refusal": failure.problem }
              : {}),
        },
      },
    ),
  );

/** Only registered failure tags cross the HTTP problem boundary. */
const handlers = {
  InvalidRequest: response,
  Refused: response,
  NoRevitSession: response,
  BridgeError: response,
  Cancelled: response,
  ReadBusy: response,
  ReadRetiring: response,
  CommandRejected: response,
  StepFailure: response,
  LocalOpError: response,
  ConsentPersistFailed: response,
  ConsentNotifyFailed: response,
  StoreClosed: response,
} as const;

export function isDoorFailure(error: unknown): error is DoorFailure {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    Object.hasOwn(handlers, error._tag) &&
    "message" in error &&
    typeof error.message === "string" &&
    "status" in error &&
    typeof error.status === "number" &&
    "problem" in error &&
    typeof error.problem === "string"
  );
}

export const httpProblems = HttpRouter.middleware<{ handles: DoorFailure }>()((handler) =>
  handler.pipe(Effect.catchTags(handlers)),
).layer;
