import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { Clock, Effect, Option } from "effect";
import { HttpMiddleware, HttpServerError, HttpServerRequest } from "effect/http";
import { REFUSAL_HEADER } from "./gateway-catalog.ts";

const SLOW_MS = 1_000;
const defaultRefusal: Readonly<Record<number, string>> = {
  403: "forbidden",
  404: "not-found",
  410: "gone",
};

let healthyPolls = 0;
let slowestHealthyPollMs = 0;

function recordHealthyPoll(durationMs: number) {
  if (healthyPolls++ === 0)
    setTimeout(() => {
      console.log(`Healthy host polls count=${healthyPolls} slowestMs=${slowestHealthyPollMs}`);
      healthyPolls = 0;
      slowestHealthyPollMs = 0;
    }, 60_000).unref();
  slowestHealthyPollMs = Math.max(slowestHealthyPollMs, durationMs);
}

export const logHttpResponse = HttpMiddleware.make((handler) => {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const started = yield* Clock.currentTimeMillis;
    return yield* handler.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          const path = request.url.split(/[?#]/, 1)[0];
          const [response, cause] =
            exit._tag === "Success"
              ? ([exit.value, Option.none()] as const)
              : HttpServerError.causeResponseStripped(exit.cause);
          if (
            request.method === "GET" &&
            path === hostProcessIdentity.healthPath &&
            response.status === 200 &&
            durationMs < SLOW_MS &&
            exit._tag === "Success"
          ) {
            recordHealthyPoll(durationMs);
            return;
          }
          const refusal = defaultRefusal[response.status];
          const message =
            Option.isSome(cause) &&
            !cause.value.reasons.every(
              (reason) =>
                reason._tag === "Interrupt" &&
                reason.annotations.has(HttpServerError.ClientAbort.key),
            )
              ? cause.value
              : "Sent HTTP response";
          yield* Effect.log(message).pipe(
            Effect.annotateLogs({
              "http.method": request.method,
              "http.url": path,
              "http.status": response.status,
              "http.durationMs": durationMs,
              ...(refusal ? { "http.refusal": response.headers[REFUSAL_HEADER] ?? refusal } : {}),
            }),
          );
        }),
      ),
    );
  });
});
