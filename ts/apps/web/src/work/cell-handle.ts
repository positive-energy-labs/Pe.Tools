import { type Author, type CellTarget, type JsonValue } from "@pe/host-contracts/agent";
import type { z } from "zod";
import type { Outcome } from "@pe/ui/write";
import type { WorkDoor, WorkOutcome } from "./use-work";

export type { WorkDoor } from "./use-work";

export interface PlainCellHandle {
  readonly value: {
    readonly edit?: { readonly value?: unknown; readonly by?: Author };
    readonly baseline?: { readonly value?: unknown };
  };
  readonly refusal: string | null;
  stage(
    value: unknown,
    history?: { label?: string },
  ): Promise<{ code: string; message: string } | null>;
  clear(history?: { label?: string }): Promise<{ code: string; message: string } | null>;
}

function readAt(doc: unknown, path: readonly string[]): Record<string, unknown> {
  let cursor: unknown = doc;
  for (const segment of path) {
    if (!cursor || typeof cursor !== "object") return {};
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor && typeof cursor === "object" ? (cursor as Record<string, unknown>) : {};
}

export const workCell = (
  product: string,
  path: readonly [string, ...string[]],
): Extract<CellTarget, { at: "cell" }> =>
  path.length === 1 || path.at(-1) === ""
    ? { at: "cell", product, cell: path.join(".") }
    : { at: "cell", product, cell: path.slice(0, -1).join("."), subject: path.at(-1)! };

export function workCellAt(
  work: WorkDoor,
  path: readonly [string, ...string[]],
  options: {
    readonly readOnly?: string | null;
    readonly onOutcome?: (outcome: WorkOutcome) => void;
  } = {},
): PlainCellHandle {
  const refusal =
    options.readOnly ?? (work.error ? work.error : work.doc === undefined ? "Reading Work…" : null);
  const leafKey = path[path.length - 1]!;
  const send = async (
    write: { readonly value: JsonValue } | { readonly clear: true },
    label: string,
  ): Promise<{ code: string; message: string } | null> => {
    if (refusal || !work.key) return { code: "refused", message: refusal ?? "No Work is open" };
    const outcome = await work.edit([{ target: workCell(work.key.route, path), ...write }], label);
    options.onOutcome?.(outcome);
    return outcome.ok
      ? null
      : {
          code: outcome.stale ? "stale_revision" : "refused",
          message: outcome.cells?.[0]?.reason ?? outcome.error,
        };
  };
  return {
    value: readAt(work.doc, path) as PlainCellHandle["value"],
    refusal,
    stage: (value, history) =>
      send({ value: value as JsonValue }, history?.label ?? `Edit ${leafKey}`),
    clear: (history) => send({ clear: true }, history?.label ?? `Clear ${leafKey}`),
  };
}

export const cellProps = (handle: PlainCellHandle, decode: z.ZodType) => ({
  staged: handle.value.edit?.value !== undefined ? (handle.value.edit.by ?? "human") : undefined,
  locked: handle.refusal,
  commit: async (value: unknown): Promise<Outcome | null> => {
    const parsed = value === null ? null : decode.safeParse(value);
    if (parsed && !parsed.success)
      return { kind: "refused", text: parsed.error.issues[0]?.message ?? "Invalid value" };
    const failure = await (parsed ? handle.stage(parsed.data) : handle.clear());
    return failure && { kind: "refused", text: failure.message };
  },
});
