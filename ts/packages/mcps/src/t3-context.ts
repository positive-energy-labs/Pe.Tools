import { readCredential, reveal, type Secret } from "@pe/host-contracts/credential-read";
import { Option, Schema } from "effect";
import {
  T3_CONTEXT_PATH,
  T3_CONTEXT_SECRET_HEADER,
  T3_CONTEXT_SECRET_VARIABLE,
} from "@pe/runtime/context";
import type { T3ContextRequest } from "./server.ts";

export const T3_THREAD_VARIABLE = "T3CODE_THREAD_ID";

export const t3ExchangeCredential = () =>
  readCredential("t3:exchange", () => process.env[T3_CONTEXT_SECRET_VARIABLE]?.trim() || undefined);

const exchanged = Schema.Struct({ context: Schema.NonEmptyString });
const refusal = Schema.Struct({
  refusal: Schema.Struct({ code: Schema.String, detail: Schema.String }),
});
export class T3ExchangeError extends Schema.TaggedError<T3ExchangeError>()("T3ExchangeError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

export async function exchangeT3Context(
  base: string,
  evidence: T3ContextRequest,
  credential: Secret,
  signal?: AbortSignal,
): Promise<Secret> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(new URL(T3_CONTEXT_PATH, base), {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        [T3_CONTEXT_SECRET_HEADER]: reveal(credential),
      },
      body: JSON.stringify(evidence),
      signal,
    });
    body = await response.json().catch(() => undefined);
  } catch (cause) {
    throw new T3ExchangeError({ message: "T3 context exchange failed.", cause });
  }
  if (!response.ok) {
    const problem = Schema.decodeUnknownOption(refusal)(body);
    const detail = Option.isSome(problem)
      ? ` ${problem.value.refusal.code}: ${problem.value.refusal.detail}`
      : "";
    throw new T3ExchangeError({ message: `T3 context refused: ${response.status}${detail}` });
  }
  const result = Schema.decodeUnknownOption(exchanged)(body);
  if (Option.isNone(result))
    throw new T3ExchangeError({ message: "The host returned an invalid T3 context." });
  return readCredential(
    evidence.kind === "claude-startup" ? "t3:startup" : "t3:context",
    () => result.value.context,
  );
}
