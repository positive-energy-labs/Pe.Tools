/**
 * The one door from the time draft to the Host's private time routes. A refusal keeps its code and
 * fixed words; nothing else crosses. Route folders never import a host door (ADR 0026), so the
 * draft beside the activity band calls through here.
 */
import type { z } from "zod";
import { peClient } from "#/host/pe-client";

export type TimeProblem = { status: number; code: string | null; message: string };
export type TimeAnswer<T> = { ok: true; value: T } | { ok: false; problem: TimeProblem };
export type TimeRoute =
  | "time.day"
  | "time.draft"
  | "time.draft.save"
  | "time.accept"
  | "time.propose.inspect"
  | "time.propose"
  | "time.propose.status"
  | "time.assist.check"
  | "time.assist"
  | "time.assist.cancel";

export async function sendTime<T>(
  id: TimeRoute,
  body: unknown,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<TimeAnswer<T>> {
  const response = await peClient.response(id, { body } as never, signal ? { signal } : undefined);
  const raw: unknown = await response.json().catch(() => null);
  if (response.ok) return { ok: true, value: schema.parse(raw) };
  // The browser receives a refusal as `{error: {code, message}}`, as every other work door reads it.
  const message = (raw as { error?: { message?: unknown } } | null)?.error?.message;
  return {
    ok: false,
    problem: {
      status: response.status,
      code: response.headers.get("x-pe-refusal"),
      message: typeof message === "string" ? message : `The Host refused (${response.status}).`,
    },
  };
}
