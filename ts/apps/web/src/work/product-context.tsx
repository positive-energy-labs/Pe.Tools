import * as Atom from "effect/reactivity/Atom";
import { useMemo, type ReactNode } from "react";
import {
  documentActTargetSchema,
  type DocumentKey,
  type ExecutionTarget,
  type JsonValue,
  type PicturePage,
  type ReadingState,
  type RouteStatePatch,
} from "@pe/agent-contracts";
import type { HostRead } from "@pe/agent-contracts/route";
import { type Members, type SubjectKey, AttentionScope } from "@pe/web-kernel/attention";
import { ValueScope } from "@pe/kit/lang/list";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { ElementIndexContext, elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import type { PlanHandle } from "@pe/kit/lang/write-action";
import { workCellAt, type WorkDoor } from "./cell-handle";
import type { HostReadResult } from "./host-read";
import type { WorkOutcome } from "./use-work";

/**
 * Provides `ValueScope`, `AttentionScope` and `NativeObservationScope` for a plain migrated
 * product pane (`duct-systems`, `fans`) so 3D hover/selection and Revit element context menus
 * work identically without Route-Kernel `TypedPane`.
 */
export function ProductPaneScope({
  route,
  documentKey,
  value,
  selected,
  members,
  references,
  children,
}: {
  readonly route: string;
  readonly documentKey: DocumentKey | null;
  readonly value: ReadingState<unknown>;
  readonly selected: readonly SubjectKey[];
  readonly members?: Members;
  readonly references: readonly { readonly elementId: number; readonly uniqueId?: string | null }[];
  readonly children: ReactNode;
}) {
  const doc = documentKey ?? `${route}:unbound`;
  const selectedAtom = useMemo(
    () => Atom.make<ReadonlySet<SubjectKey>>(() => new Set(selected)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selected.join(",")],
  );
  const pairs = references.map((r) => `${r.elementId}=${r.uniqueId ?? ""}`).join();
  const elements = useMemo(
    () => elementIndex(references),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pairs],
  );
  const act = documentActTargetSchema.safeParse({ key: documentKey ?? undefined }).data;
  const stale = value.state === "refreshing" || value.state === "stale";
  const observation = {
    scope: stale
      ? null
      : { document: documentKey, source: "native" as const, ...(act ? { act } : {}) },
    references,
  };
  return (
    <ValueScope value={value}>
      <ElementIndexContext value={elements}>
        <AttentionScope doc={doc} selected={selectedAtom} members={members}>
          <NativeObservationScope value={observation}>{children}</NativeObservationScope>
        </AttentionScope>
      </ElementIndexContext>
    </ValueScope>
  );
}

/**
 * Build a plain DrawContext-compatible adapter directly over `useWork()`, `useHostRead()`,
 * TanStack search params, and `useCommand()` for migrated product panes (`duct-systems`, `fans`).
 * ZERO Route-Kernel runtime (`TypedMount`, `TypedShell`, `resource-stream.ts`).
 */
export function buildProductDrawContext<
  TPage extends Record<string, unknown>,
  TValue,
  TWork,
  TEdit = unknown,
>({
  route,
  page,
  setPose,
  setQuery,
  setSelected,
  target,
  value,
  reads,
  work,
  editPatches,
  describeEdit,
  verbs,
  readOnly,
  onWorkOutcome,
  refresh,
}: {
  readonly route: string;
  readonly page: TPage;
  readonly setPose: (patch: Partial<PicturePage> & Record<string, unknown>) => void;
  readonly setQuery: (patch: Record<string, unknown>) => void;
  readonly setSelected: (items: readonly { readonly kind: "focus"; readonly id: string }[]) => void;
  readonly target: ExecutionTarget | null;
  readonly value: HostReadResult<TValue>["reading"];
  readonly reads: ReadonlyMap<string, HostReadResult<unknown>["reading"]>;
  readonly work: WorkDoor & { readonly doc: TWork | undefined };
  readonly editPatches?: (edit: TEdit) => readonly RouteStatePatch[];
  readonly describeEdit?: (meta: unknown) => { readonly label?: string };
  readonly verbs: Readonly<
    Record<
      string,
      | PlanHandle
      | {
          readonly run: (input?: unknown) => Promise<unknown>;
          readonly pending?: boolean;
          readonly refusal?: string | null;
          readonly failure?: string | null;
        }
    >
  >;
  readonly readOnly?: string | null;
  readonly onWorkOutcome?: (outcome: WorkOutcome) => void;
  readonly refresh: () => void;
}) {
  const selectionItems =
    (page.selected as readonly { readonly kind: "focus"; readonly id: string }[] | undefined) ?? [];

  const cellsState = work.error
    ? { state: "refused" as const, reason: work.error }
    : work.doc === undefined
      ? { state: "reading" as const }
      : readOnly
        ? { state: "refused" as const, reason: readOnly }
        : { state: "ready" as const };

  const patch = async (
    patches: readonly RouteStatePatch[],
    history?: unknown,
  ): Promise<{ readonly code?: string; readonly message: string } | null> => {
    if (readOnly) return { code: "refused", message: readOnly };
    const described = describeEdit && history ? describeEdit(history) : undefined;
    const label =
      described?.label ??
      (history &&
      typeof history === "object" &&
      "label" in history &&
      typeof (history as { label?: unknown }).label === "string"
        ? (history as { label: string }).label
        : undefined);
    const outcome = await work.apply(patches, {
      ...(label ? { label } : {}),
      ...(history !== undefined ? { meta: history as JsonValue } : {}),
    });
    onWorkOutcome?.(outcome);
    if (!outcome.ok)
      return { code: outcome.stale ? "stale_revision" : "refused", message: outcome.error };
    return null;
  };

  return {
    target,
    value,
    page: {
      read: () => page,
      pose: (next: Record<string, unknown>) => setPose(next),
      query: (next: Record<string, unknown>) => setQuery(next),
      select: (items: readonly { readonly kind: "focus"; readonly id: string }[]) =>
        setSelected(items),
    },
    selection: {
      read: () => selectionItems,
      set: (items: readonly { readonly kind: "focus"; readonly id: string }[]) =>
        setSelected(items),
    },
    read: (source: HostRead) =>
      reads.get(source.key) ?? { state: "reading" as const, publication: null },
    absent: (state: { readonly state?: string; readonly reason?: string }) =>
      state.state === "refused" || state.state === "stale" ? (
        <OutcomeLine
          kind="refused"
          label="Unavailable"
          says={state.reason ?? "Reading unavailable"}
        />
      ) : (
        <p role="status" className="p-2 t-small text-ink-2">
          Loading…
        </p>
      ),
    refresh,
    verb: (id: string) => {
      const handle = verbs[id];
      if (!handle) throw Error(`Unknown verb "${id}" on ${route}`);
      return handle;
    },
    cells: {
      doc: work.doc,
      state: cellsState,
      owner: () => ({ route, label: "Work" }),
      at: (path: readonly [string, ...string[]]) =>
        workCellAt(work, path, { readOnly, onOutcome: onWorkOutcome }),
      patch,
      edit: async (edit: TEdit, history?: unknown) => {
        if (!editPatches) return { code: "unsupported", message: "No edit adapter" };
        return patch(editPatches(edit), history);
      },
      label: (_edit: TEdit, verb: string) => verb,
    },
  };
}
