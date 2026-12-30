import { everyRefusalCode, type RefusalCode, type NextMove } from "@pe/host-contracts/agent";
import type { Refusal } from "@pe/host-internal/refused";
import { Effect, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

export class InvalidRead extends Schema.TaggedError<InvalidRead>()("InvalidRequest", {
  message: Schema.String,
  status: Schema.Number,
  problem: Schema.Literals(everyRefusalCode),
  read: Schema.optionalKey(
    Schema.Struct({ seq: Schema.Number, deps: Schema.Array(Schema.String) }),
  ),
}) {}

export type DoorFailure = {
  readonly _tag: keyof typeof handlers;
  readonly message: string;
  readonly status: number;
  readonly problem: string;
  readonly next?: NextMove;
  readonly evidence?: unknown;
  readonly nativeOutcome?: unknown;
  readonly refusal?: Refusal;
  readonly read?: InvalidRead["read"];
};

export const REFUSAL_HEADER = "x-pe-refusal";

export const refusalOf = (response: HttpServerResponse.HttpServerResponse) =>
  everyRefusalCode.find((code) => code === response.headers[REFUSAL_HEADER]);

type HttpRefusal = Pick<DoorFailure, "message" | "status" | "next"> & {
  readonly problem: RefusalCode;
};

export function refusalJson(
  door: "identity" | "permission" | "call" | "work",
  failure: HttpRefusal,
  neverSent = false,
): readonly [object, { status: number; headers: Record<string, string> }] {
  const { problem: code, message, status } = failure;
  const init = { status, headers: { [REFUSAL_HEADER]: code } };
  switch (door) {
    case "identity":
      return [{ refusal: { code, detail: message, next: failure.next } }, init] as const;
    case "permission":
      return [
        { error: message, refusal: { code, detail: message, next: failure.next } },
        init,
      ] as const;
    case "call":
      return [
        {
          error: message,
          message,
          refusal: { code, reason: message, next: failure.next },
          ...(neverSent && { notDispatched: true }),
        },
        init,
      ] as const;
    case "work":
      return [
        { ok: false, kind: "error", error: message, refusal: { code, next: failure.next } },
        init,
      ] as const;
  }
}

export const identityRefusal = (problem: RefusalCode, message: string, status: number) =>
  HttpServerResponse.jsonUnsafe(...refusalJson("identity", { problem, message, status }));

export const doorProblemJson = (failure: DoorFailure) =>
  [
    {
      kind: failure._tag,
      message: failure.message,
      problem: failure.problem,
      next: failure.next,
      status: failure.status,
      evidence: failure.evidence,
      nativeOutcome: failure.nativeOutcome,
      ...(failure._tag === "Refused" ? { refusal: failure.refusal } : {}),
      ...("read" in failure && { read: failure.read }),
    },
    {
      status: failure.status,
      headers: {
        "content-type": "application/problem+json",
        ...(failure._tag === "ReadRetiring" || failure._tag === "ReadBusy"
          ? { "retry-after": "1" }
          : {}),
        [REFUSAL_HEADER]: failure.refusal?.code ?? failure.problem,
      },
    },
  ] as const;

export const logDoorFailure = ({
  problem,
  status,
  message,
}: Pick<DoorFailure, "problem" | "message" | "status" | "next">) =>
  Effect.logWarning(
    `door.failed problem=${problem} status=${status} reason=${JSON.stringify(message)}`,
  );

const response = (failure: DoorFailure) =>
  Effect.as(logDoorFailure(failure), HttpServerResponse.jsonUnsafe(...doorProblemJson(failure)));

const handlers = {
  InvalidRequest: response,
  Refused: response,
  NoRevitSession: response,
  BridgeError: response,
  Cancelled: response,
  ReadBusy: response,
  ReadRetiring: response,
  LocalOpError: response,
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
