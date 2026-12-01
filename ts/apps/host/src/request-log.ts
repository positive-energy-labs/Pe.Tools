import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { Clock, Effect, Option } from "effect";
import { HttpMiddleware, HttpServerError, HttpServerRequest } from "effect/http";
import { REFUSAL_HEADER } from "./control.ts";

const SLOW_MS = 1_000;
const defaultRefusal: Readonly<Record<number, string>> = {
  403: "forbidden",
  404: "not-found",
  410: "gone",
};

export const logHttpResponse = HttpMiddleware.make((handler) =>
  Effect.gen(function* () {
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
          )
            return;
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
  }),
);
