import { type DocumentKey } from "@pe/host-contracts/agent";
import { OBSERVED, type SavedSelection } from "./schema.ts";
import { Effect } from "effect";
import { Refused } from "../services.ts";

export const HISTORY_POINT_HEADER = "x-pe-history-point";
export const HISTORY_RESTORE_HEADER = "x-pe-history-restore";

export type HeaderBag =
  | Headers
  | Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

const header = (headers: HeaderBag | undefined, name: string): string | null => {
  if (!headers) return null;
  const value = headers instanceof Headers ? headers.get(name) : headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.length > 0 ? first : null;
};

export interface HistoryHeaders {
  readonly point: string | null;
  readonly restore: boolean;
}

export const historyHeaders = (headers: HeaderBag | undefined): HistoryHeaders => {
  const point = header(headers, HISTORY_POINT_HEADER);
  return {
    point,
    restore: point !== null && header(headers, HISTORY_RESTORE_HEADER) === point,
  };
};

export const pointSelection = (
  held: HistoryHeaders,
  document: DocumentKey,
): SavedSelection | null =>
  held.point === null
    ? null
    : { document, target: { kind: "point", id: held.point }, intent: "saved", origin: OBSERVED };

export const historyReadOnly = () =>
  new Refused({
    next: { kind: "person" },
    problem: "history.read-only",
    status: 409,
    message: "History checkpoints are read-only; return to live Revit before writing",
  });

export const requireLive = (headers: HeaderBag | undefined): Effect.Effect<void, Refused> =>
  historyHeaders(headers).point === null ? Effect.void : Effect.fail(historyReadOnly());
