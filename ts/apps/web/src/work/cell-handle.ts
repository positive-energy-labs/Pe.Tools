import {
  cellPatches,
  type JsonValue,
  type RouteStatePatch,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import type { Outcome } from "@pe/ui/write";
import type { WorkEdit, WorkOutcome } from "./use-work";

/** Minimal Work surface needed by Work cells and plain route editors. */
export interface WorkDoor {
  /** Null when no document or file is bound: nothing loads and every write refuses. */
  readonly key: WorkKey | null;
  readonly doc: unknown;
  readonly revision: number | undefined;
  readonly loading: boolean;
  readonly error: string | null;
  readonly apply: (patches: readonly RouteStatePatch[], edit?: WorkEdit) => Promise<WorkOutcome>;
  readonly restore: (
    patches: readonly RouteStatePatch[],
    edit?: Omit<WorkEdit, "kind">,
  ) => Promise<WorkOutcome>;
  readonly undo: () => Promise<WorkOutcome>;
  readonly redo: () => Promise<WorkOutcome>;
}

/** A cell's read/write handle over `useWork()`; `cellProps` draws it with write's `Cell`. */
export interface PlainCellHandle {
  readonly owner: { readonly route: string; readonly label: string };
  readonly value: {
    readonly edit?: { readonly value?: unknown; readonly by?: "human" | "pea" };
    readonly baseline?: { readonly value?: unknown };
  };
  readonly facts: Record<string, never>;
  readonly freshness: "current";
  readonly refusal: string | null;
  stage(
    value: unknown,
    history?: { label?: string },
  ): Promise<{ code: string; message: string } | null>;
  clear(history?: { label?: string }): Promise<{ code: string; message: string } | null>;
  accept(history?: { label?: string }): Promise<{ code: string; message: string } | null>;
  deny(history?: { label?: string }): Promise<{ code: string; message: string } | null>;
  undo(): Promise<{ code: string; message: string } | null>;
  delete(history?: { label?: string }): Promise<{ code: string; message: string } | null>;
  transitions(): {
    kind: "clear";
    run: () => Promise<{ code: string; message: string } | null>;
  }[];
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
 * Adapt `useWork()` into a cell handle at `path` (e.g. `["name", regionCode]`,
 * `["cells", key]`, `["fields", pointer]`). Writes go directly through `work.apply(patches, { label })`
 * with `expectedRevision`; stale refusals return `{ code: "stale_revision", message }` and `useWork`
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
  const currentCell = isDraft ? held : held;
  const refusal =
    options.readOnly ?? (work.error ? work.error : work.doc === undefined ? "Reading Work…" : null);

  const send = async (
    patches: readonly RouteStatePatch[],
    label?: string,
  ): Promise<{ code: string; message: string } | null> => {
    if (refusal) return { code: "refused", message: refusal };
    const outcome = await work.apply(patches, label ? { label } : {});
    options.onOutcome?.(outcome);
    if (!outcome.ok) {
      return {
        code: outcome.stale ? "stale_revision" : "refused",
        message: outcome.error,
      };
    }
    return null;
  };

  const parentPath = path.slice(0, -1);
  const leafKey = path[path.length - 1]!;

  const stage = (value: unknown, history?: { label?: string }) => {
    const patches: RouteStatePatch[] = isDraft
      ? cellPatches(parentPath, leafKey, currentCell as never, {
          kind: "set",
          rung: { value: value as JsonValue },
        })
      : [{ path: [...path], value: value as JsonValue }];
    return send(patches, history?.label ?? `Edit ${leafKey}`);
  };

  const clear = (history?: { label?: string }) => {
    const patches: RouteStatePatch[] = isDraft
      ? cellPatches(parentPath, leafKey, currentCell as never, { kind: "clear" })
      : [{ path: [...path], value: null }];
    return send(patches, history?.label ?? `Clear ${leafKey}`);
  };

  const accept = (history?: { label?: string }) => {
    if (!isDraft) return Promise.resolve(null);
    const edit = (held as { edit?: { value?: unknown } }).edit;
    if (!edit || edit.value === undefined) return Promise.resolve(null);
    const patches = cellPatches(parentPath, leafKey, currentCell as never, {
      kind: "set",
      rung: { value: edit.value as JsonValue },
    });
    return patches.length
      ? send(patches, history?.label ?? `Accept ${leafKey}`)
      : Promise.resolve(null);
  };

  const deny = (history?: { label?: string }) => clear(history);

  const hasEdit = isDraft && "edit" in held && held.edit != null;
  const transitions = (): {
    kind: "clear";
    run: () => Promise<{ code: string; message: string } | null>;
  }[] => {
    if (!hasEdit) return [];
    return [{ kind: "clear" as const, run: () => clear() }];
  };

  return {
    owner: { route: work.key?.route ?? "", label: work.key?.route ?? "No Work" },
    value: currentCell as PlainCellHandle["value"],
    facts: {},
    freshness: "current",
    refusal,
    stage,
    clear,
    accept,
    deny,
    undo: async () => {
      const outcome = await work.undo();
      options.onOutcome?.(outcome);
      return outcome.ok
        ? null
        : { code: outcome.stale ? "stale_revision" : "refused", message: outcome.error };
    },
    delete: clear,
    transitions,
  };
}

/**
 * The handle as write's `Cell` reads it (COHESION "Write loss audit": the app's adapter). The
 * value decodes against the domain first; null clears the staged edit; a refusal is the cell's.
 */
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
