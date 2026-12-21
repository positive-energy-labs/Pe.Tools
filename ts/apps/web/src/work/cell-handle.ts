import {
  type Author,
  cellPatches,
  type JsonValue,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import type { Outcome } from "@pe/ui/write";
import type { WorkDoor, WorkOutcome } from "./use-work";

export type { WorkDoor } from "./use-work";

/** A cell's read/write handle over `useWork()`; `cellProps` draws it with write's `Cell`. */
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
  /** What staging `change.value` (or clearing the stage) sends, for a caller applying many cells as one edit. */
  editOf(change: { readonly value: unknown } | "clear"): {
    readonly patches: readonly RouteStatePatch[];
    readonly label: string;
  };
}

function readAt(doc: unknown, path: readonly string[]): Record<string, unknown> {
  let cursor: unknown = doc;
  for (const segment of path) {
    if (!cursor || typeof cursor !== "object") return {};
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor && typeof cursor === "object" ? (cursor as Record<string, unknown>) : {};
}

/**
 * Adapt `useWork()` into a cell handle at `path`. Writes go directly through `work.apply` with
 * `expectedRevision`; stale refusals return `{ code: "stale_revision", message }` and `useWork`
 * reloads the snapshot automatically.
 */
export function workCellAt(
  work: WorkDoor,
  path: readonly [string, ...string[]],
  options: {
    readonly readOnly?: string | null;
    readonly onOutcome?: (outcome: WorkOutcome) => void;
    readonly draft?: boolean;
  } = {},
): PlainCellHandle {
  const held = readAt(work.doc, path);
  const isDraft = options.draft !== false;
  const refusal =
    options.readOnly ?? (work.error ? work.error : work.doc === undefined ? "Reading Work…" : null);
  const parentPath = path.slice(0, -1);
  const leafKey = path[path.length - 1]!;

  const send = async (
    patches: readonly RouteStatePatch[],
    label?: string,
  ): Promise<{ code: string; message: string } | null> => {
    if (refusal) return { code: "refused", message: refusal };
    const outcome = await work.apply(patches, label ? { label } : {});
    options.onOutcome?.(outcome);
    return outcome.ok
      ? null
      : { code: outcome.stale ? "stale_revision" : "refused", message: outcome.error };
  };

  const editOf: PlainCellHandle["editOf"] = (change) =>
    change === "clear"
      ? {
          patches: isDraft
            ? cellPatches(parentPath, leafKey, held as never, { kind: "clear" })
            : [{ path: [...path], value: null }],
          label: `Clear ${leafKey}`,
        }
      : {
          patches: isDraft
            ? cellPatches(parentPath, leafKey, held as never, {
                kind: "set",
                rung: { value: change.value as JsonValue },
              })
            : [{ path: [...path], value: change.value as JsonValue }],
          label: `Edit ${leafKey}`,
        };
  const sendEdit = (change: Parameters<typeof editOf>[0], label?: string) => {
    const planned = editOf(change);
    return send(planned.patches, label ?? planned.label);
  };

  return {
    value: held as PlainCellHandle["value"],
    refusal,
    stage: (value, history) => sendEdit({ value }, history?.label),
    clear: (history) => sendEdit("clear", history?.label),
    editOf,
  };
}

/** The handle as write's `Cell` reads it: decodes against the domain first; null clears the edit. */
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
