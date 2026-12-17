/**
 * The one History header parser. Every door (read values, `/call`, `/pe/*` routes, `/pe/history`)
 * reads the viewed point here, so no door drops, renames or re-derives it.
 */
import { type DocumentKey } from "@pe/host-contracts/agent";
import { OBSERVED, type SavedSelection } from "./schema.ts";
import { Effect } from "effect";
import { Refused } from "../services.ts";

/** A viewed History point: reads answer from it; any write carrying it fails `409 history.read-only`. */
export const HISTORY_POINT_HEADER = "x-pe-history-point";
/** `now`: this side reads live while the point stays held for the other side. */
export const HISTORY_COMPARE_HEADER = "x-pe-history-compare";
/** Equal to the point header: the one explicit Restore of that point's Work. */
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
  /** The viewed point, whatever this side reads. */
  readonly point: string | null;
  /** This side reads live (Compare) although a point is held. */
  readonly compare: boolean;
  /** The request is the explicit Restore of the viewed point. */
  readonly restore: boolean;
}

export const historyHeaders = (headers: HeaderBag | undefined): HistoryHeaders => {
  const point = header(headers, HISTORY_POINT_HEADER);
  return {
    point,
    compare: point !== null && header(headers, HISTORY_COMPARE_HEADER) === "now",
    restore: point !== null && header(headers, HISTORY_RESTORE_HEADER) === point,
  };
};

/**
 * The one rule for which side a request reads: the viewed point it answers from, or null when it
 * reads live (no point, or Compare `now` with the point still held for the other side). Every door
 * spells its side through this; admission (what a held point lets through) stays the door's own.
 */
export const sideOf = (held: HistoryHeaders): string | null => (held.compare ? null : held.point);

/** The saved side of a viewed point for one document, or null when this side reads live. */
export const pointSelection = (
  held: HistoryHeaders,
  document: DocumentKey,
): SavedSelection | null => {
  const point = sideOf(held);
  return point === null
    ? null
    : { document, target: { kind: "point", id: point }, intent: "saved", origin: OBSERVED };
};

export const historyReadOnly = () =>
  new Refused({
    problem: "history.read-only",
    status: 409,
    message: "History checkpoints are read-only; return to live Revit before writing",
  });

/** Fail closed whenever a write carries a viewed point. */
export const requireLive = (headers: HeaderBag | undefined): Effect.Effect<void, Refused> =>
  historyHeaders(headers).point === null ? Effect.void : Effect.fail(historyReadOnly());
