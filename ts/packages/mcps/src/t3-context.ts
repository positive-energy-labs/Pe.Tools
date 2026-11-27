import { Effect, Option, Schema } from "effect";
import {
  T3_CONTEXT_PATH,
  T3_CONTEXT_SECRET_HEADER,
  T3_CONTEXT_SECRET_VARIABLE,
} from "@pe/runtime/context";
import type { T3ContextRequest } from "./server.ts";

export const T3_THREAD_VARIABLE = "T3CODE_THREAD_ID";

export const t3ExchangeCredential = () => process.env[T3_CONTEXT_SECRET_VARIABLE]?.trim();

const exchanged = Schema.Struct({ context: Schema.NonEmptyString });
const refusal = Schema.Struct({
  refusal: Schema.Struct({ code: Schema.String, detail: Schema.String }),
});
export class T3ExchangeError extends Schema.TaggedError<T3ExchangeError>()("T3ExchangeError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

export const exchangeT3Context = Effect.fn("Pea.exchangeT3Context")(function* (
  base: string,
  evidence: T3ContextRequest,
  credential: string,
) {
  const { response, body } = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(new URL(T3_CONTEXT_PATH, base), {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", [T3_CONTEXT_SECRET_HEADER]: credential },
        body: JSON.stringify(evidence),
        signal,
      });
      const body: unknown = response.ok
        ? await response.json()
        : await response.json().catch(() => undefined);
      return { response, body };
    },
    catch: (cause) => new T3ExchangeError({ message: "T3 context exchange failed.", cause }),
  });
  if (!response.ok) {
    const problem = Schema.decodeUnknownOption(refusal)(body);
    const detail = Option.isSome(problem)
      ? ` ${problem.value.refusal.code}: ${problem.value.refusal.detail}`
      : "";
    return yield* new T3ExchangeError({
      message: `T3 context refused: ${response.status}${detail}`,
    });
  }
  return (yield* Schema.decodeUnknownEffect(exchanged)(body)).context;
});
