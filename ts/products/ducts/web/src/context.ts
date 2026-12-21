import type { Immutable, Many, ReadingState, SubjectRefCode } from "@pe/host-contracts/agent";
import { subjectOf } from "@pe/host-contracts/agent/subject-ref";

export const reasonOf = (reading: ReadingState<unknown>): string =>
  "reason" in reading && reading.reason ? reading.reason : "Unavailable";

export const valueOf = <T>(reading: ReadingState<T>): Immutable<T> | undefined =>
  "value" in reading ? reading.value : undefined;

export const refusalOf = (reading: ReadingState<unknown>): string | null =>
  reading.state === "refused" || reading.state === "stale"
    ? (reading.reason ?? "Unavailable")
    : null;

export function namesOf(value: Many<SubjectRefCode>): string[] | "all" {
  if (value.kind === "all") return "all";
  return value.ids.map((code) => {
    const { key } = subjectOf(code);
    return Array.isArray(key) ? key.join(":") : String(key);
  });
}

export type WorkPatchError = { readonly code?: string; readonly message: string } | null;
